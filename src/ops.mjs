import { HEADS, isHandoff } from './prompts.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Operations shared by the MCP server and the command line:
// putting a session on the canvas, merging threads, and merging data sets.
import { isPrivate, mayReadPrivate, INBOX, COLS, isTodo, RETURN_LIMIT, evolveConfig, absorb, leadsTo, addCommit, checkImport, createThread, shapeDoc, findThreadByName, nameKey, goalOf, hashId, lastCommit, parseTs, readConfig, samePlace, insidePlace, threadById, threadIdOf } from './store.mjs';
import { headline, firstLine } from './git-events.mjs';
import { AGENT, bindSession, gitRoot, logGitEvents, repoInfo, resumeLink, sessionThread, turnBody, rel } from './hook.mjs';
import { listLive } from './live.mjs';
import { MAIN, isMain, parseRole, roleText } from './roles.mjs';
import { AGENTS, agentOf, isMachine, noteHanded, plainId, q, remote, resumeThere, runFlags, tmuxName } from './agents.mjs';
import { desktopSessions } from './desktop.mjs';
import { NOT_PROJECT, elsewhere, findCopy, placesOf } from './places.mjs';
import { remoteLiveSync } from './remote.mjs';
import { tr } from './i18n.mjs';
import { findTranscript, projectsRoot } from './transcript.mjs';
import { terms } from './precedents.mjs';

const norm = nameKey; // 论文：x is 论文:x (as findThreadByName)

// A line by id or name, or else by a part of its name that matches exactly one line; several
// matches is an error that names them. For looking lines up and binding to them; creating a
// line, forking and merging keep to exact names, so a short name never lands somewhere unexpected.
export function findThreadLoose(d, ref) {
  const exact = resolveThreadRef(d, ref);
  if (exact || !norm(ref)) return exact;
  const hits = Object.values(d.threads).filter(t => norm(t.name).includes(norm(ref)));
  if (hits.length > 1) throw new Error(`"${ref}" matches several lines: ${hits.map(t => t.name).join(', ')}`);
  return hits.length ? hits[0].id : null;
}

export function resolveThreadRef(d, ref) {
  if (!ref) return null;
  if (ref === INBOX) return ref;
  const t = threadById(d, ref); // also an id the line had before it got a stable one
  return t ? t.id : findThreadByName(d, ref);
}

export { isTodo }; // src/store.mjs, so the hooks count the to-dos trace_tasks lists

export { goalOf } from './store.mjs';

/**
 * Goals and to-dos per thread: the thread's goal and its tasks (open ones only unless includeDone).
 * Threads that are done or merged show up only while they still have open tasks.
 */
export function listTasks(d, { thread, includeDone = false, assignee, ids = null, crossedOnly = false } = {}) {
  const only = thread ? findThreadLoose(d, thread) : null;
  if (thread && !only) throw new Error(`No thread "${thread}"`);
  const by = {};
  // ids: only these to-dos, open or done, each with its full text (what a dispatch message names and leaves out).
  for (const c of Object.values(d.commits)) if (isTodo(c) && (!assignee || c.assignee === assignee) && (!ids || ids.includes(c.id)) && (!crossedOnly || crossed(c))) (by[threadIdOf(d, c)] ||= []).push(c);
  // An archived project's lines (on the History wall) are out of the list unless asked for by name.
  const tids = only ? [only] : [INBOX, ...Object.keys(d.threads).filter(id => ids || !d.threads[id].archived)];
  return tids.map(id => {
    const th = id === INBOX ? { name: 'Inbox', status: 'active' } : d.threads[id];
    const tasks = (by[id] || []).sort((a, b) => a.ts - b.ts);
    // Two open to-dos with one title (a script that logged the same line twice) read as one thing done twice: sameAs names the first.
    const first = new Map(); for (const c of tasks) if (!c.done && !first.has(norm(c.title))) first.set(norm(c.title), c.id);
    const open = tasks.filter(c => !c.done).sort((a, b) => !!b.returned - !!a.returned), review = tasks.filter(c => c.done && c.toReview).length; // a returned one first
    // autopilot: also a round lit on a line merged into this one (its to-dos are here, autopilotStop counts them here)
    return {
      id, name: th.name, ...(th.group ? { group: th.group } : {}), goal: goalOf(th), status: th.status || 'active', ...(id !== INBOX && Object.values(d.threads).some(t => t.autopilot && t.autopilot.session && leadsTo(d, t) === th) ? { autopilot: true } : {}), done: tasks.length - open.length, total: tasks.length, ...(review ? { toReview: review } : {}),
      tasks: (includeDone || ids || crossedOnly ? [...open, ...tasks.filter(c => c.done)] : open).map(c => ({ id: c.id, title: c.title, ...(!c.done && first.get(norm(c.title)) !== c.id ? { sameAs: first.get(norm(c.title)) } : {}), ...(ids ? { body: c.body || '', ...((c.links || []).length ? { links: c.links } : {}) } : {}), ...(c.assignee ? { assignee: c.assignee } : {}), ...(c.role ? { role: c.role } : {}), ...(c.on ? { on: c.on } : {}),
        ...(c.returned && !c.done ? { returned: c.returned.note || '(no reason given)', ...(c.returned.n > 1 ? { returns: c.returned.n } : {}) } : {}),
        ...(c.done ? { done: true, doneBy: c.doneBy || null, doneAt: c.doneAt ? new Date(c.doneAt).toISOString() : null, ...(c.toReview ? { toReview: true } : {}), ...(crossed(c) ? { crossed: { for: forRole(c) || '主力', by: c.doneRole || '主力' } } : {}) } : {}) })),
    };
  }).filter(r => (ids ? r.tasks.length : r.total || r.goal)).filter(r => only || ids || !['done', 'merged'].includes(r.status) || r.total > r.done);
}

/**
 * Marks a task done, or open again with done: false. task is its id or its title (exact, else a
 * unique partial match), within thread if given. by records who ticked it: 'human' or an agent's name.
 */
// A to-do by id, or by title (exact, else a unique partial match) among the open (or done) ones.
export function findTodo(d, { task, thread, done = false }) {
  const ref = String(task || '').trim();
  if (!ref) throw new Error('Which task? Pass its id or title');
  // By id the same rules hold as by title: ticking a done one again overwrote the person's tick and the agent's evidence,
  // and a session's first prompt (a task, not a to-do) could be ticked where no one reviews it. The thread is not looked at:
  // an agent names the line it was bound to, which may have been merged away or renamed since.
  const byId = Object.hasOwn(d.commits, ref) && d.commits[ref];
  if (byId && byId.kind === 'task') {
    if (!isTodo(byId)) throw new Error(`"${byId.title}" is a session's first prompt, not a to-do on the list`);
    if (!!byId.done !== !!done) throw new Error(`"${byId.title}" is ${byId.done ? 'already done' : 'still open'}`);
    return byId;
  }
  const tid = thread ? findThreadLoose(d, thread) : null;
  if (thread && !tid) throw new Error(`No thread "${thread}"`);
  const pool = Object.values(d.commits).filter(x => isTodo(x) && !!x.done === !!done && (!tid || threadIdOf(d, x) === tid));
  const want = norm(ref), exact = pool.filter(x => norm(x.title) === want);
  const hits = exact.length ? exact : pool.filter(x => norm(x.title).includes(want));
  // An id this machine has never seen: most likely added on another machine and not synced here yet (retryAfterSync).
  if (!hits.length && !Object.hasOwn(d.commits, ref) && /^(c(?=[a-z]*\d)[a-z0-9]{13}|c-git-[0-9a-f]{12})$/.test(ref)) throw Object.assign(new Error(`No to-do with id ${ref} on this machine`), { notHere: true }); // the shapes of uid() and git records' ids
  if (hits.length !== 1) throw new Error(hits.length ? `${hits.length} tasks match "${ref}"; pass the id or the thread` : `No ${done ? 'done' : 'open'} task matches "${ref}"`);
  return hits[0];
}

// An agent's tick waits for the person's review (the Goals sheet: Pass, or Return with a reason); result is its one-line
// account of what it did and where. The person's own tick needs none.
// Crossed: an agent ticked a to-do meant for another role on the line (or for the main agent). doneRole is the role of the
// session that ticked it, '' for the main agent; it is kept only for an agent's tick whose session is known. Only recorded, never stopped.
const forRole = c => (c.role && !MAIN.test(c.role) ? c.role : '');
export const crossed = c => !!c.done && typeof c.doneRole === 'string' && c.doneRole !== forRole(c);
export function setTaskDone(d, { task, thread, done = true, by = 'human', result = '', evidence = '', session = '' }) {
  const c = findTodo(d, { task, thread, done: !done });
  c.done = !!done;
  if (done) {
    c.doneBy = by; c.doneAt = Date.now();
    if (by === 'human') delete c.toReview; else c.toReview = true;
    const s = by !== 'human' && session && d.sessions[session];
    if (s) c.doneRole = isMain(s.role) ? '' : s.role.name; else delete c.doneRole;
    if (result) c.result = String(result).slice(0, 500);
    // How the agent checked it (a test run and what it showed, a screenshot); a tick after a return brings its own.
    if (evidence) c.evidence = String(evidence).slice(0, 500); else delete c.evidence;
  } else { delete c.doneBy; delete c.doneAt; delete c.toReview; delete c.doneRole; }
  return c;
}

/**
 * Hands a to-do (or a whole thread) to an agent: sets the to-do's assignee and returns the command
 * that starts that agent on the thread. TRACE_CANVAS_THREAD binds the new session through the
 * SessionStart hook; the prompt also asks for trace_bind in case the hook cannot see it.
 */
// The folder a new session on a line starts in, on this machine or another (on). It always starts (Bin, 12/10). The
// places 0.5.0 took it from, in 0.5.0's order: the line's own folder (its note, which a project's move updates), a session
// of the line running here, where its sessions last worked on that machine (startDir: also the lines it was forked from),
// the repository it was put on (history --repo); but a home folder or, here, a folder that is gone is passed over while
// another is there (Bin, 12/8: 「以后agent能分文件夹的尽量不要在主目录做」). Read from the sessions each time, so nothing is
// written to the line and a newer session is taken up by itself; a folder given once (dispatch --cwd) comes first, and
// the session started there is what the line remembers next time. Only when there is no other: 0.5.0's own choice, a home
// folder or none, with `hint` saying so (said on the line once). Returns { dir, hint }.
const HOMEISH = /^\/(?:(?:Users|home)\/[^/]+|root)?\/?$/;
// Nor an agent's own folders (~/.gemini/config, ~/.claude) or scratch space: the folders that are no project's (places.mjs).
const noProject = dir => HOMEISH.test(dir) || NOT_PROJECT.test(dir.replace(/\/?$/, '/'));
function startDir(d, th, env, on = '', ok = () => true) {
  const me = readConfig(env).machine;
  for (let t = th, n = 0; t && n < 8; t = d.threads[t.parent], n++) {
    if (!on && lineDir(t) && ok(lineDir(t))) return lineDir(t);
    const s = Object.values(d.sessions || {}).filter(s => s.thread === t.id && s.cwd && ok(s.cwd) && (on ? s.machine === on : (!s.machine || s.machine === me) && fs.existsSync(s.cwd))).sort((a, b) => (b.last || 0) - (a.last || 0))[0];
    if (s) return s.cwd;
  }
  return '';
}
export function lineFolder(d, th, { on = '', cwd = '', live = [] } = {}, env = process.env) {
  if (cwd) return { dir: cwd, hint: '' };
  const me = readConfig(env).machine, m = on || me, here = m === me;
  const notHome = dir => !!dir && !noProject(dir) && !(here && samePlace(dir, os.homedir()));
  const repo = th.repoDir && fs.existsSync(th.repoDir) ? th.repoDir : '';
  const pick = ok => here ? [lineDir(th), live[0] && live[0].cwd, startDir(d, th, env, '', ok), repo].find(x => x && ok(x) && fs.existsSync(x)) || '' : startDir(d, th, env, on, ok);
  const dir = pick(notHome);
  if (!dir) return { dir: pick(() => true), hint: noFolder(th, m) };
  // There, whether a folder is still there is known only when the command runs: the line's other folders on that machine,
  // newest first, are tried after it (cd a || cd b …), so a gone one falls to the next instead of the home folder.
  const there = s => s.thread === th.id && s.machine === on;
  const more = here ? [] : [...new Set(Object.values(d.sessions || {}).filter(s => there(s) && notHome(s.cwd || '')).sort((a, b) => (b.last || 0) - (a.last || 0)).map(s => s.cwd))].filter(x => !samePlace(x, dir)).slice(0, 3);
  return { dir, hint: '', more };
}
// Said to a session that lands on a line (SessionStart, trace_bind) when it is not in the line's folder here (Bin, 12/10:
// the agent finds where the line's agents worked and works there). An agent's own working folder does not always move
// mid-session (Claude Code's goes back to where it started), so it is told to work there by cd in each command and full
// paths. '' when it is in it, or started in a project folder of its own on a line with none (that one is the line's next).
export function folderAdvice(d, th, cwd, env = process.env) {
  if (!th || !cwd) return '';
  const me = readConfig(env).machine, { dir, hint } = lineFolder(d, th, {}, env);
  const homeish = x => noProject(x) || samePlace(x, os.homedir());
  if (hint) return homeish(cwd) ? `"${th.name}" has no project folder on this machine yet (its sessions here worked only in the home folder). Ask the person which folder its work is in and work there (cd in each command, full paths); kept as the line's note on the page, it is the line's folder from then on.` : '';
  if (insidePlace(cwd, dir)) return '';
  const ofLine = s => s.thread === th.id && (!s.machine || s.machine === me);
  const worked = [...new Set(Object.values(d.sessions || {}).filter(s => ofLine(s) && s.cwd).sort((a, b) => (b.last || 0) - (a.last || 0)).map(s => s.cwd))]
    .filter(x => !homeish(x) && !samePlace(x, dir) && fs.existsSync(x)).slice(0, 3);
  if (!homeish(cwd) && worked.some(x => insidePlace(cwd, x))) return ''; // one of the line's folders, if not the latest
  return `This session is in ${cwd}, not in the line's project folder ${dir} (${dir === lineDir(th) ? "the line's own, its note" : 'where its sessions here last worked'})${worked.length ? `; its sessions here also worked in ${worked.join(', ')}` : ''}. Work in ${dir}: cd there in each command and use full paths (your own working folder may not move mid-session). If the person says the line's folder is another, it is kept as the line's note on the page.`;
}
/** Checks a folder given for this once (dispatch --cwd, hand --cwd); returns it resolved. */
export function checkFolder(dir, machine, env = process.env) {
  const here = machine === readConfig(env).machine;
  if (!path.isAbsolute(String(dir)) || /[\u0000-\u001f\u007f]/.test(dir)) throw new Error(`A line's folder is a whole path (from /): "${String(dir).slice(0, 80)}"`);
  if (HOMEISH.test(dir) || (here && samePlace(dir, os.homedir()))) throw new Error(`${dir}: not a home folder or /; agents start in the line's project folder`);
  if (here && !fs.existsSync(dir)) throw new Error(`${dir} is not a folder on this machine`);
  return path.resolve(dir);
}
// On another machine: the agent's program is looked for first, so a missing one is said in so many words (the pane's
// last line, startDetached) instead of a shell's "command not found" deep in a tmux error.
const needThere = (key, m) => { const bin = agentOf(key).resume('x').split(' ')[0]; return `command -v ${bin} >/dev/null || { echo ${q(`${bin} was not found on ${m} (looked in the PATH, ~/.local/bin, ~/.gemini/bin, /opt/homebrew/bin, /usr/local/bin): install it there or put it on the PATH`)}; exit 127; }; `; };
const noFolder = (th, m) => `"${th.name}" has no project folder on ${m} yet (no session of it there worked outside the home folder): started as before; give one once with --cwd <folder>, and the session started there is remembered`;
export function handTo(d, { ref, to, thread, remote = false, here = true, on = '', prompt: own = null, model = '', effort = '', cwd = '', say = true, role = '' }, env = process.env) {
  // role: the new session's role on the line ("网页：写产品网页"); it gives it to itself with trace_bind, and the hooks from this prompt.
  const r = parseRole(role), bind = r ? ` and role "${roleText(r)}"` : '';
  // say: false for a command only offered (option B of a busy row, a fallback inside another): no note on the line for it.
  // on: the machine the command runs on (here: false); its folder there is lineFolder's for that machine.
  const ag = Object.hasOwn(AGENTS, to) ? AGENTS[to] : null;
  if (!ag) throw new Error(`Hand to whom? One of ${Object.keys(AGENTS).join(', ')}`);
  const f = runFlags(to, { model, effort }); // before anything is assigned: an agent that has no such flag throws
  let todo = null, tid = Object.hasOwn(d.commits, ref) && d.commits[ref].kind !== 'task' ? null : resolveThreadRef(d, ref);
  if (!tid || tid === INBOX) { todo = findTodo(d, { task: ref, thread }); tid = threadIdOf(d, todo); todo.assignee = to; }
  if (todo && r) { if (MAIN.test(r.name)) delete todo.role; else todo.role = r.name; }
  // A merged line's work goes on on the line it leads to, as a record logged to it does (addCommit).
  if (tid !== INBOX && d.threads[tid]) tid = leadsTo(d, d.threads[tid]).id;
  const th = tid === INBOX ? null : d.threads[tid];
  if (!th) throw new Error('Put the to-do on a line first; the inbox has no folder or goal to hand over');
  // Ids go into shell commands as they are (TRACE_CANVAS_THREAD=…, a tmux session's name), and imported data may carry any id.
  for (const id of [tid, todo && todo.id]) if (id && !/^[\w-]+$/.test(id)) throw new Error(`"${String(id).slice(0, 40)}" is not an id this can start a session with`);
  const live = listLive(env).filter(s => sessionThreadOf(d, s, env) === tid).sort((a, b) => b.lastSeen - a.lastSeen);
  // here: false for a command run on another machine (on): its folder there may be gone, and the agent still starts (2>/dev/null).
  const { dir, hint, more = [] } = lineFolder(d, th, { on: here ? '' : on, cwd, live }, env);
  const there = [dir, ...more].map(x => `cd ${q(x)} 2>/dev/null`).join(' || ') + (more.length ? ` || echo ${q(`No folder of "${oneLine(th.name)}" is left on ${on}: started in the home folder`)}` : '');
  // Said once on the line too, so the person sees it where the line's work is, not only in this command's output.
  if (say && hint && !Object.values(d.commits).some(c => c.thread === tid && c.noFolderHint)) addCommit(d, { thread: tid, kind: 'note', title: hint, agent: AGENT, extra: { noFolderHint: true } });
  // A prompt of the caller's own (trace_fork's) still opens as a hand-over: the hooks know it by that (it is never a
  // to-do) and put the new session on the line from it, where TRACE_CANVAS_THREAD does not reach (Codex's shared daemon).
  const prompt = own ? oneLine(isHandoff(own) ? own : `${HEADS.hand} "${brief(th.name, 80)}" (thread ${tid}). First call the MCP tool trace_bind with thread "${tid}"${bind}. ${own}`)
    // A to-do handed over is that one to-do: the person picked it. A line handed over is all of the agent's to-dos on it.
    : oneLine(todo ? `${HEADS.hand} "${brief(th.name, 80)}" (thread ${tid}) for one to-do: ${brief(todo.title)} [${todo.id}]. First call the MCP tool trace_bind with thread "${tid}"${bind}. Read the to-do in full with trace_tasks (ids ["${todo.id}"]) and the line with trace_read_thread for context (ideas logged on it are there). Do this one, tick it with trace_task_done and give the result, and log decisions and results with trace_log. The other to-dos on the line are not part of this hand-over.`
      : `${HEADS.hand} "${brief(th.name, 80)}" (thread ${tid}). First call the MCP tool trace_bind with thread "${tid}"${bind}. Then read the line with trace_read_thread (ideas logged on it are there) and call trace_tasks with mine: true for the goal and your to-dos, work through them, and tick each one with trace_task_done when it is done. Log decisions and results with trace_log.`);
  // A to-do marked private, given to the local model: its run keeps its reply off the canvas (a private line does that by itself).
  // The local model's run ends with its turn, and nobody is there to say "go on": it is told to finish in one go.
  const whole = to === 'local' ? `${prompt} Do the whole of it in this one run, to the end: a plan alone is not a result, and nobody answers a question asked in your reply.${th.private ? ' This line is private: your records stay on it. To tell the line it was forked from anything, use trace_report (what was done and where the files are, never the data).' : ''}` : prompt;
  const run = remote && ag.remote ? ag.remote(oneLine(th.name), whole, f) : ag.launch(whole, f + (to === 'local' && todo && todo.private ? '--private ' : ''));
  return { thread: th, todo, live, ...(hint ? { hint } : {}), command: `${here ? '' : needThere(to, on || 'that machine')}${!dir ? '' : here ? `cd ${q(dir)} && ` : `${there}; `}TRACE_CANVAS_THREAD=${tid}${todo && !own ? ` TRACE_CANVAS_TODO=${todo.id}` : ''} ${run}` };
}
// What deciding a line's agent needs, read once: every session the canvas knows, and which of them run now (here from
// the live files; on another machine from its own, read once per machine, over ssh by default).
export function agentContext(d, env = process.env, awayLive = remoteLiveSync) {
  const me = readConfig(env).machine, known = new Map(threadSessions(d, null, env).map(s => [s.id, s]));
  const live = new Map(liveSessions(d, env).sessions.map(s => [s.id, s])), away = new Map();
  const machineOf = id => known.get(id).machine || me;
  const runOf = id => {
    const m = machineOf(id);
    if (m === me) return live.get(id);
    if (!away.has(m)) away.set(m, new Map(awayLive(m).sessions.map(x => [x.id, x])));
    return away.get(m).get(id);
  };
  return { me, known, machineOf, runOf, ranked: new Map() };
}
/**
 * The session that is a line's agent: the one question dispatch, Autopilot and the page's "talk to this line's agent"
 * all ask, answered in one place (each used to answer it its own way, and each was patched apart from the others).
 * machine: only that machine's sessions; agent: only that kind (claude, codex…). Returns its id, or undefined: a new one.
 */
export function lineAgent(d, tid, { machine = '', agent = '', role = '' } = {}, ctx = agentContext(d)) {
  const { me, known, machineOf, runOf } = ctx, onLine = id => known.has(id) && known.get(id).thread === tid;
  if (!ctx.ranked.has(tid)) {
    const cs = Object.values(d.commits).filter(c => threadIdOf(d, c) === tid);
    const at = new Map(), past = new Map(), worked = (id, ts, m = at) => { if (id && ts > (m.get(id) || 0)) m.set(id, ts); };
    // Work here: what a session did while on this line, or a result it logged here from another line. A to-do, idea or
    // decision it logs for this line from elsewhere hands work over, and a session bound to another line since has left.
    // The note the hooks write when a session ends is not work: any idle session leaves one.
    for (const c of cs) {
      const id = c.fromSession || (c.kind !== 'note' && c.session);
      if (id && (onLine(id) || (c.fromSession && c.kind === 'agent'))) worked(id, c.ts);
      else if (id && c.kind !== 'note') worked(id, c.ts, past);
    }
    // No session has worked here yet: the sessions the line has (bound to it, or there by their folder), else one that
    // worked here and moved to another line since: it may well still be open, and it knows the line.
    if (!at.size) for (const [id, e] of Object.entries(d.sessions || {})) if (e.thread === tid) worked(id, e.last || 1);
    if (!at.size) for (const [id, ts] of past) worked(id, ts);
    // Automated prompts (a Codex <heartbeat> and the like) are not anyone working on the line.
    ctx.ranked.set(tid, [...at].sort((a, b) => b[1] - a[1]).map(([id]) => id).filter(id => known.has(id) && !/^<[\w-]+>/.test(String(known.get(id).title || '').trim())));
  }
  // Among those on one machine when the to-dos are for it: the line's own sessions first (one that only logged a result
  // here from its own line, when none has worked here); of those a running one, this machine's before another's (whose
  // messages do not reach it yet); then this machine's latest; then the latest anywhere. A to-do assigned to an agent
  // goes only to that agent's sessions (or a new one of it).
  // A session on a machine whose name is no host name (setup takes any; data from elsewhere) cannot be reached from here.
  const pool = ctx.ranked.get(tid).filter(id => (!machine || machineOf(id) === machine) && (machineOf(id) === me || isMachine(machineOf(id))) && (!agent || known.get(id).agent === AGENTS[agent].name) && !known.get(id).gone
    // A stopped session here whose folder is gone cannot be resumed (cd fails): the to-dos get a new session, as handTo does.
    && !(machineOf(id) === me && !runOf(id) && known.get(id).cwd && !fs.existsSync(known.get(id).cwd))), best = c => c.find(id => machineOf(id) === me && runOf(id)) || c.find(id => runOf(id)) || c.find(id => machineOf(id) === me) || c[0];
  // A role: only the sessions on this line that have it (none: a new session takes it).
  const roleOf = id => known.get(id).role;
  if (role && !MAIN.test(role)) return best(pool.filter(id => onLine(id) && roleOf(id) && roleOf(id).name === role));
  // The main agent: never one with a role of its own (a blind reviewer). Then by how it came to the line: handed it
  // (bound) first, then there by its folder, then moved here by a merge; the latest only within one of these. A blind
  // reviewer merged in a minute after the CV's author worked took the author's to-dos (12/10).
  const main = pool.filter(id => isMain(roleOf(id))), own = main.filter(onLine), c = own.length ? own : main;
  const tier = id => (known.get(id).merged ? 2 : known.get(id).bound || roleOf(id) ? 0 : 1);
  for (const k of [0, 1, 2]) { const got = best(c.filter(id => tier(id) === k)); if (got) return got; }
  return undefined;
}
/**
 * Dispatch: hands each line's new to-dos to the agent that works on that line and says how to wake it.
 * The line's agent is the session that last did work there, on this machine or another: its turns' records while it is
 * still on the line, or a result it logged there from elsewhere (not the note the hooks write when a session ends, which
 * any idle session leaves, nor a to-do it hands over), else the session the line has. New means open, nobody has it, and that session does not know it: the person logged
 * it (on the page, the phone, the command line) or another session did. all: every open to-do nobody has. refs are
 * lines or to-dos (id or title): a to-do named goes to its line's agent whoever logged it. Assigns them. One row per line:
 *   message  a running Claude Code session here: send it `prompt` (`name` is what other sessions message it by,
 *            desktopId its address in the Claude app)
 *   busy     another agent working right now, or a session running on another machine: it takes the prompt only there;
 *            `command` starts a new session instead, so the person can choose: paste it there when it stops, or start anew
 *            a row with `pane` is an idle session in tmux: deliverRow types the prompt into it (`woken`); `noted`: a note is
 *            left on a running session here, handed over by its Stop hook when its turn ends (handedStop in src/hook.mjs)
 *   resume   run `command`, which resumes the session with the prompt (over ssh for another machine's session)
 *   start    run `command`: a new session        self  the caller's own line: the to-dos are the caller's
 * on: the machine to do them on (a to-do can carry its own, `on`); they go to that machine's session, or a new one there.
 * Each row has the machine its to-dos are for (`on`) when there is one. awayLive(machine) gives another machine's running
 * sessions (over ssh by default).
 */
export function dispatch(d, { refs = [], all = false, self = null, on = '', awayLive = remoteLiveSync, prompt: promptFor = null, ownSession = false, model = '', effort = '', cwd = '', role: roleArg = '' } = {}, env = process.env) {
  // role: the to-dos dispatched are for that role ("网页：写产品网页"; its session, or a new one given it).
  const given = parseRole(roleArg);
  // model, effort: the agents this starts or resumes run on them. A running session keeps the model it runs on, so with
  // either one given its to-dos go to a new session instead (the row's `instead`); an agent with no such flag throws.
  const want = !!(model || effort);
  if (on && !isMachine(on)) throw new Error(`"${String(on).slice(0, 60)}" is not a machine name`); // before a row: it goes into ssh commands
  const lines = new Set(), named = new Set();
  for (const ref of refs) {
    // What a ref names, the exact first: a record's id, a line's id or whole name, an open to-do's whole title; only then
    // a line or a to-do whose name contains the words ("Fix login" was taken for the line "Fix login flow" while a to-do
    // was titled exactly that).
    const rec = Object.hasOwn(d.commits, ref), want = norm(ref); // a record's id goes to findTodo, which checks it is an open to-do
    const exact = !rec && want ? Object.values(d.commits).filter(x => isTodo(x) && !x.done && norm(x.title) === want) : [];
    let id = rec ? null : resolveThreadRef(d, ref), several = null;
    if (!id && exact.length !== 1) try { id = findThreadLoose(d, ref); } catch (e) { several = e; }
    if (id && id !== INBOX) { lines.add(id); continue; }
    let c;
    try { c = exact.length === 1 ? exact[0] : findTodo(d, { task: ref }); } catch (e) { throw several || (/^No /.test(e.message) ? new Error(`No line or open to-do "${ref}"`) : e); }
    if (threadIdOf(d, c) === INBOX) throw new Error(`"${c.title}" is in the inbox: put it on a line first`);
    named.add(c.id);
  }
  if (!refs.length) for (const t of Object.values(d.threads)) if (!['done', 'merged'].includes(t.status) && !t.archived) lines.add(t.id);
  const tids = [...lines, ...[...named].map(id => threadIdOf(d, d.commits[id]))].filter((t, i, a) => a.indexOf(t) === i);
  const ctx = agentContext(d, env, awayLive), { known, me, runOf } = ctx;
  // cwd: where the line's new sessions start, this once (one line); the session started there is its folder next time.
  let once = '';
  if (cwd) {
    const n = tids.length;
    if (n > 1 || !n) throw new Error(`--cwd is one line's folder: name that one line (or its to-dos), not ${n || 'no'} lines`);
    once = checkFolder(cwd, on || me, env);
  }
  const rows = [], byLine = new Map(); // each line's records, read once: per line it read every record (7 s for 300 lines, 50k records)
  for (const c of Object.values(d.commits)) { const t = threadIdOf(d, c); if (!byLine.has(t)) byLine.set(t, []); byLine.get(t).push(c); }
  for (const tid of tids) {
    const th = d.threads[tid], cs = byLine.get(tid) || [];
    const pick = (machine, agent, role) => lineAgent(d, tid, { machine, agent, role }, ctx);
    // The line's open to-dos nobody has, in one group per machine they are for (dispatch's `on`, else the to-do's own).
    const groups = new Map();
    for (const c of cs) if (isTodo(c) && !c.done && (named.has(c.id) || (lines.has(tid) && !c.assignee))) {
      // Autopilot: the whole line goes to one session (its prompt makes every to-do its own); it asks about what it cannot do there.
      // A to-do's machine that is no host name (synced, imported) is no machine: it made the whole dispatch throw. One the
      // person gave (on) is refused with its reason, below.
      // A to-do for a role (c.role) goes to that role's session, one group per role.
      if (given) { if (MAIN.test(given.name)) delete c.role; else c.role = given.name; }
      const g = ownSession ? '\t\t' : `${on || (isMachine(c.on) || (c.on && c.on === me) ? c.on : '')}\t${AGENTS[c.assignee] ? c.assignee : ''}\t${c.role && !MAIN.test(c.role) ? c.role : ''}`;
      groups.set(g, [...(groups.get(g) || []), c]);
    }
    for (const [g, group] of groups) {
      // ownSession (Autopilot): the line's session only when it worked on nothing else, so it brings its memory of this
      // line and no other line's to-dos; one that also worked elsewhere (the caller, often) gets a new session instead.
      const [machine, agentWas, role] = g.split('\t'), picked = pick(machine, agentWas, role), only = id => Object.values(d.commits).every(c => (c.fromSession || c.session) !== id || c.kind === 'note' || threadIdOf(d, c) === tid);
      // A role whose sessions are all gone: a new session of the same kind of agent, given the role as it was (its mark too).
      const past = role ? [...known.values()].filter(x => x.thread === tid && x.role && x.role.name === role).sort((a, b) => b.last - a.last)[0] : null;
      const agent = agentWas || (past && !picked ? Object.keys(AGENTS).find(k => AGENTS[k].name === past.agent) || '' : '');
      const roleSays = role ? roleText(past ? past.role : given && given.name === role ? given : { name: role }) : '';
      const instead = want && picked && runOf(picked) ? picked : null;
      const sid = picked && !instead && (!ownSession || only(picked)) ? picked : null, s = sid && known.get(sid);
      const todos = group.filter(c => named.has(c.id) || all || !s || !c.agent || (c.fromSession && c.fromSession !== sid)).sort((a, b) => a.ts - b.ts);
      if (!todos.length) continue;
      const away = s ? (s.machine && s.machine !== me ? s.machine : '') : (machine && machine !== me ? machine : '');
      const run = sid && runOf(sid);
      const key = agent || ((s || instead) ? Object.keys(AGENTS).find(k => AGENTS[k].name === (s || known.get(instead)).agent) || 'claude' : 'claude');
      const f = runFlags(key, { model, effort }); // throws before this row assigns anything
      // Those this dispatch assigns: deliverRow takes the assignee back off them when the agent does not start.
      const assigned = todos.filter(c => !c.assignee).map(c => c.id);
      for (const c of todos) c.assignee ||= key; // an assignee someone set stays
      // What the agent is told: the new to-dos by id and the start of their titles (cut, so a terminal never cuts the
      // message; the id reads the rest), to do first; then the line's other written to-dos that are ready. One that waits
      // for the person, is to be discussed first or is shelved is left alone, without a question each time someone dispatches.
      // More than 20 are not all listed (a message typed into tmux is cut off past 16 KB): the rest are the agent's on the line.
      const shown = todos.slice(0, 20), ids = JSON.stringify(shown.map(c => c.id));
      // fresh: a new session, which is also told to bind (hooks bind it by this prompt; where they do not run, this does).
      // whole: the line was dispatched as a line, to its own agent. To-dos picked by name, or a group for one machine or one
      // kind of agent (two agents told to go on with the rest would both take the same to-do), are those and no more.
      const whole = lines.has(tid) && (ownSession || g === '\t\t');
      const roles = cs.some(c => c.role) || [...known.values()].some(x => x.thread === tid && x.role); // the line has roles: said only then
      const say = fresh => oneLine(promptFor ? promptFor(th, tid, todos) : `${HEADS.todos} "${brief(th.name, 80)}" (thread ${tid})${role ? `, for the role "${role}",` : ''} are yours: ${shown.map((c, i) => `${i + 1}) ${brief(c.title)} [${c.id}]`).join('; ')}${todos.length > shown.length ? `; and ${todos.length - shown.length} more, assigned to you on the line` : ''}. ${fresh ? `First call the MCP tool trace_bind with thread "${tid}"${roleSays ? ` and role "${roleSays}"` : ''}. ` : ''}${role ? `They are for the role "${role}" only: if that is not your role on this line, log a note "Not mine [<ids>]" with trace_log and stop. ` : ''}Titles may be cut short here: read each in full with trace_tasks (ids: ${ids}) and do them in order; read the line with trace_read_thread for context. Tick each with trace_task_done (task: its id, result: what you did and where it is) when it is done; use trace_log (thread "${tid}") only for a decision you made or a question. ${whole ? `Then call trace_tasks with thread "${tid}" for the other open to-dos on the line and do the ones that are ready to be done and are yours or unassigned, reading each in full (ids) before you start it. Leave as it is a to-do that waits for the person, is to be discussed first, is shelved, ${roles ? 'is assigned to another agent, or is for a role (another agent on the line has it)' : 'or is assigned to another agent'}.` : 'Only these: the other to-dos on the line are not part of this.'} Ask before anything outward or hard to undo (publishing, email or messages to people, a force-push, deleting, permissions or credentials): get it ready, leave the to-do open and log its question with trace_log (kind "note", title "Question: <the question> [<its id>]"); the same for a to-do you cannot decide: do not guess, go on with the next.`);
      const prompt = say(false);
      const row = { thread: { id: tid, name: th.name }, agent: key, todos: todos.map(c => ({ id: c.id, title: c.title })), ...(machine ? { on: machine } : {}), ...(assigned.length ? { assigned } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(instead ? { instead } : {}) };
      if (!s) {
        // A new session; on another machine over ssh, from its home folder (the line's folder is this machine's).
        const h = handTo(d, { ref: tid, to: key, remote: key === 'claude', here: !away, on: away, prompt: say(true), model, effort, cwd: once }, env), cmd = h.command;
        rows.push({ ...row, action: 'start', ...(h.hint ? { hint: h.hint } : {}), ...(away ? { machine: away, ...awayRun(away, cmd, todos[0].id) } : hereRun(cmd, todos[0].id)) });
        continue;
      }
      const session = { id: sid, title: s.title || (run && (run.title || run.prompt)) || '', status: run ? run.status : 'off', ...(away ? { machine: away } : {}), ...(run && run.desktopId ? { desktopId: run.desktopId } : {}), ...(run && run.name ? { name: run.name } : {}) };
      const action = sid === self ? 'self' : away ? (run ? 'busy' : 'resume') : run && key === 'claude' ? 'message' : run ? 'busy' : 'resume'; // a running session is never resumed in a second window: idle in tmux it is typed into (pane), else a note waits for its turn to end
      const freshCmd = () => handTo(d, { ref: tid, to: key, remote: key === 'claude', here: !away, on: away, prompt: say(true), model, effort, cwd: once, say: false }, env).command;
      const fresh = () => (away ? remote(away, freshCmd()) : freshCmd());
      // On another machine the session's folder may be gone (its transcript sits under it): then a new session.
      const name = oneLine(th.name), wake = !s.cwd ? AGENTS[key].wake(sid, prompt, name, f) : away
        ? `${needThere(key, away)}if cd ${q(s.cwd)} 2>/dev/null; then ${AGENTS[key].wake(sid, prompt, name, f)}; else echo ${q(`${s.cwd} is gone: a new session instead`)}; ${freshCmd()}; fi`
        : `cd ${q(s.cwd)} && ${AGENTS[key].wake(sid, prompt, name, f)}`;
      // A running session is not left to the person to paste into. Idle in tmux (here or there): the prompt is typed into
      // its pane (deliverRow). Here, a note is left on it as well: the Stop hook hands it over when its turn ends
      // (handedStop), so one that is working takes the to-dos up as soon as it stops; cleared when the prompt reaches it.
      // ponytail: a session on another machine gets no note (its hooks read that machine's data); it is typed into or reported busy.
      const there = run && sid !== self;
      const pane = there && run.status === 'idle' && run.pane && run.tty ? { pane: { machine: away, socket: run.tmux || '', pane: run.pane, tty: run.tty } } : {};
      const noted = there && !away && d.sessions && d.sessions[sid];
      if (noted) noteHanded(d.sessions[sid], prompt, [tid, ...todos.map(c => c.id)]);
      rows.push({ ...row, action, session, prompt, ...pane, ...(noted ? { noted: true } : {}), ...(action === 'resume' ? (away ? awayRun(away, wake, sid.slice(0, 8)) : hereRun(wake, sid.slice(0, 8))) : action === 'busy' ? { command: fresh() } : {}) });
    }
  }
  return rows;
}
// ---------- Autopilot (beta): a line's to-dos, worked until the person turns it off ----------
// The decision profile: a decision or note titled with it and a version ("决策画像 v0", "decision profile v2"), on any line. null when there is none yet.
export function decisionProfile(d) {
  // The highest version wins; within a version the first record is the profile, later ones are its additions.
  const v = c => (c.kind === 'decision' || c.kind === 'note' ? Number(((c.title || '').match(/(?:决策画像|decision profile)\s*v(\d+)/i) || [])[1] ?? -1) : -1);
  return Object.values(d.commits).filter(c => v(c) >= 0).sort((a, b) => v(b) - v(a) || a.ts - b.ts)[0] || null;
}
// What the agent is told: clear the line's open to-dos by the profile, log each decision with its rule, never do the
// outward or risky things, check the switch before each to-do. What it cannot decide it asks about in a Question record
// and skips, so one question never ends the round; a to-do is its own unless a running session is on it. It stops to ask
// (an Autopilot summary with the count and the questions together) only once nothing else is left.
export function autopilotPrompt(d, th, tid, evolve = null) {
  const p = decisionProfile(d);
  const rules = p ? `Follow the decision profile, record ${p.id} (read it with trace_read_thread on its line "${(d.threads[p.thread] || {}).name || p.thread}").`
    : 'There is no decision profile yet, so follow these: H1 do the core first, nothing unasked; H2 a hand-over counts only when the other session has started on it; H3 commit, push your commits and restart your own services yourself, but ask first before publishing anything outside, sending email or messages, force-pushing or rewriting pushed history, changing permissions or credentials, opening ports to the internet, or deleting for good; H4 ask about whatever these do not cover.';
  return `${HEADS.autopilot} "${th.name}" (thread ${tid}): the goal is to clear this line's open to-dos: each one ends done and ticked, or waiting on the person with its question asked. First call trace_bind with thread "${tid}", read the line with trace_read_thread and its to-dos with trace_tasks (thread "${tid}"). Then open this round's Quest, so the round is one card on the line instead of a string of records: trace_quest with question "Autopilot: clear the to-dos of ${th.name}" and thread "${tid}". Log the round's Plan, every decision and every Worker record with trace_log and quest: its id. Questions and the Autopilot summary go on the line itself (no quest), where the person sees them; when you log the summary, also close the Quest with trace_quest (quest: its id, conclusion: what the round did, the count, and where things are). After the person answers, the next round opens a new Quest. Go as far as you can without the person; only this line's to-dos, not other lines'. First sort the open to-dos: those that must go in order (one needs another's result, or they change the same files or use the same browser, GPU or account) and those that stand alone; log the split as one decision titled "Plan: …". Do the in-order ones yourself, one at a time, so your context carries over. A stand-alone to-do big enough to be worth a fresh read of the project goes to a subagent of your own, in its own git worktree, at most 2 at a time: log "Worker: <its title> [<its id>]" when you hand it over, naming the id of every to-do it gets (one worker on several to-dos names them all), and give the worker only that to-do, what to read, where to put the result and your limits below. When a worker reports, check its result (the diff, the tests, the files) before you tick the to-do, and merge its branch yourself: commit where you merge it, or leave it on its branch for the person, never as uncommitted changes in a checkout other sessions share. Small ones you do yourself; with no subagents, do them all in order. A to-do is yours whoever logged it and whatever its assignee says (that names a kind of agent, not someone holding it), unless another session running now (trace_live) has logged work on it on this line in the last two hours: leave that one to it. ${rules} For every decision, log it with trace_log as "what you did · the rule it rests on". Push your own commits to the repository (never force) and restart your own services yourself; never send email or messages to people, publish anything outside, force-push or rewrite pushed history, change permissions or credentials, open ports to the internet or delete for good: get those ready and leave them waiting on the person. A to-do that needs the person's yes, touches security, is not covered by a rule or is listed as swinging does not stop the round: log its question with trace_log (kind "note", title "Question: <the question> [<its id>]"), leave it open and go on with the next one. Before each to-do call trace_tasks; if the line no longer shows autopilot: true, the person stopped it: stop there. Ticked to-dos waiting for the person's review (toReview) do not stop you: clear the line, the person reviews them together. When you tick a to-do, give trace_task_done a result: one line on what you did and where it is, for the person's review; and evidence: how you checked it works (the test or command you ran and what it showed, or where a screenshot is), or that you could not check it and why. A to-do with returned: was sent back by the person with that reason: do it first, by the reason; one with returns: ${RETURN_LIMIT} or more has failed that often: do not try it again, log its Question (what to change in the to-do or its goal) and go on. Autopilot stays on until the person turns it off. Only when every open to-do is done, waiting on the person or with another running session, and no worker of yours is still on one, log one record whose title starts with "Autopilot summary" and goes on with the count, as "Autopilot summary: cleared N · M wait on you · K with others": what you did since the last one and on which rule, what the round cost (run \`trace-canvas tokens --thread ${tid}\` and give its lines: your own tokens and your workers' apart, so rounds done in order and in parallel can be compared), then all the questions together; then stop and ask. When the person answers, log the answer as a decision naming the to-do's id ([<its id>]) and go on the same way, until the line is clear or only questions are left. When the profile does not settle a decision, look before you ask: like cases on the canvas (trace_precedents: past decisions, Questions with the person's answers, ticks the person passed or returned; follow how the person judged then), lessons of finished projects (memory_recall, type lesson), and the decisions on archived lines of a like project (trace_read_thread); say which you rest on.${evolve ? ' ' + evolveRules(th, evolve) : ''}`;
}
// Self-iteration: when the to-dos are cleared the agent does not stop, it sets its own next ones toward the goal, judged by
// the person's measure: measure, change one thing, measure again, keep it or undo it (as autoresearch does), within a budget.
export function evolveRules(th, e) {
  const until = new Date(e.until || Date.now() + e.hours * 36e5).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  return `Self-iteration is on for this line: when its open to-dos are cleared, do not stop. The goal: ${goalOf(th) || th.name}. The measure that judges a round better or worse: ${e.metric}. Each round: 1) measure where things stand now by that measure; 2) set 1-3 new to-dos with trace_log (kind "task", this line), each titled "Evolve: …", its body saying what it should move on the measure and how you will check; never busywork: a to-do that names no change on the measure is not set; 3) do them like any other to-do; 4) measure again and log one decision titled "Evolve round N: kept · <measure before → after>" or "Evolve round N: reverted · …": keep what moved the measure the right way, undo what did not (revert the commit, park or delete the draft), and say what the next round tries. Budget: at most ${e.rounds} rounds, until ${until}. Stop self-iterating when the budget is spent, when two rounds in a row kept nothing, or when the next step needs the person; then log the "Autopilot summary" with the measure round by round and stop.${e.limits ? ` Limits set by the person: ${e.limits}.` : ''} Outward steps (publishing, posting, sending, spending money) stay the person's even here: prepare them and ask in a Question.`;
}
/**
 * Other machines' running sessions are read over ssh, which must never happen under the data lock (one held over 4 s is
 * taken from it, and the slow write then overwrites the others): a dry run on a copy reads them, the real run reuses them.
 */
export function awayCache(read = remoteLiveSync) { const m = new Map(); return x => { if (!m.has(x)) m.set(x, read(x)); return m.get(x); }; }
/** Starts a round: every open to-do on the line goes to its agent with the Autopilot prompt (rows as dispatch). */
export function startAutopilot(d, { thread, self = null, awayLive = remoteLiveSync, evolve = null }, env = process.env) {
  const tid = resolveThreadRef(d, thread), th = tid && tid !== INBOX && d.threads[tid];
  if (!th) throw new Error(`No line "${thread}"`);
  // A round running here is not started again over it: its agent would read the switch as off and stop.
  const cur = th.autopilot && th.autopilot.session;
  if (cur && cur !== self && listLive(env).some(s => s.id === cur)) throw new Error(`Autopilot already runs on "${th.name}" (session ${cur.slice(0, 8)}): turn it off first`);
  const cfg = evolveConfig(evolve), now = Date.now(), ev = cfg && { ...cfg, until: now + cfg.hours * 36e5 };
  let open = Object.values(d.commits).filter(c => isTodo(c) && !c.done && threadIdOf(d, c) === tid).map(c => c.id);
  // Self-iteration starts on a line with nothing open too: its first to-do is to measure and set the first round.
  if (!open.length && ev) open = [addCommit(d, { thread: tid, kind: 'task', title: readConfig(env).lang === 'en' ? 'Evolve: measure where things stand and set the first round of to-dos' : 'Evolve：量一下现状，按衡量标准定第一轮待办', body: `Measure: ${ev.metric}`, agent: 'Trace Canvas' }).id];
  if (!open.length) throw new Error(`"${th.name}" has no open to-dos for Autopilot`);
  const rows = dispatch(d, { refs: open, self, awayLive, prompt: () => autopilotPrompt(d, th, tid, ev), ownSession: true }, env);
  // Asked; it runs once a session's hook takes the prompt (src/hook.mjs), or at once when the line is the caller's own.
  th.autopilot = { ...(rows.some(r => r.action === 'self') ? { at: now, session: self, on: now } : { at: now }), ...(ev ? { evolve: ev } : {}) };
  if (cfg) th.evolve = cfg; // kept on the line, so the page offers the same settings next time
  delete th.apStopped; // a new round: the session stopped last time may take it up again
  return rows;
}
export function stopAutopilot(d, { thread }) {
  const tid = resolveThreadRef(d, thread), th = tid && d.threads[tid];
  if (!th) throw new Error(`No line "${thread}"`);
  // The session that was running it is held at its next tool call (autopilotGate in src/hook.mjs) until the person
  // speaks to it or a new round starts, so turning it off stops it there, not only before its next to-do.
  // Also a round lit on a line since merged into this one: trace_tasks and the Stop push show it on this line, so this
  // is where the person turns it off (the merged line is folded into this one on the page).
  for (const t of Object.values(d.threads)) if (t === th || (t.autopilot && leadsTo(d, t) === th)) {
    if (t.autopilot && t.autopilot.session) t.apStopped = { session: t.autopilot.session, at: Date.now() };
    delete t.autopilot;
  }
  return th;
}

// The command is typed into a terminal, so a name or to-do with a line break must not end it early.
// One line of plain text: no control characters (C0, C1), line separators or bidi overrides, which a terminal may act on.
const oneLine = s => String(s).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ');
// A to-do in a message typed into a session: enough of its title to know it by (the agent works without the tools, the
// person reads the terminal), short enough that the line is not cut; the id reads the rest (trace_tasks, ids).
const brief = (t, n = 40) => { const a = [...(oneLine(t == null ? '' : t).trim() || '(no title)')]; return a.length > n ? `${a.slice(0, n).join('')}…` : a.join(''); };
const sessionThreadOf = (d, s, env) => sessionThread(d, s, env).threadId;
// The folder a line works in: the repository path the hooks keep in its note.
export const lineDir = th => { const n = String((th && th.note) || '').trim(); return /^\/\S*$/.test(n) && fs.existsSync(n) ? n : ''; };
// Only an agent's own command with a plain id: a record's link or a session's stored command from another machine is run.
const RESUME = /^(claude --resume|codex resume|gemini --resume|grok -r|agy --conversation|trace-canvas local --resume) \w[\w.-]{0,127}$/;

/**
 * Every session the canvas knows, newest first, each on the line it stays on: the session table,
 * plus older sessions known only from their records (their newest record's line). `command`
 * resumes it from its folder, so anyone can pick a line's session up again instead of starting anew.
 */
export function sessionList(d, tid = null) {
  const rec = new Map(), aName = m => !!m && typeof m === 'string'; // kept as it is, also one that is no host name: what reaches ssh is checked there
  for (const c of Object.values(d.commits)) {
    if (!c.session) continue;
    const r = rec.get(c.session) || { last: 0, at: Infinity };
    if (c.ts > r.last) Object.assign(r, { last: c.ts, thread: threadIdOf(d, c), agent: c.agent || r.agent, machine: c.machine || r.machine });
    if (c.kind === 'task' && c.ts < r.at) Object.assign(r, { at: c.ts, title: c.title });
    const link = (c.links || []).find(l => RESUME.test(l));
    if (link) r.resume = link;
    rec.set(c.session, r);
  }
  const table = d.sessions || {};
  // A session id, cwd or machine from synced or imported data goes into a command: one that is no id is left out, a folder
  // with control characters (typed into a Terminal window they act as keys) or a machine that is no host name is not used.
  const all = [...new Set([...Object.keys(table), ...rec.keys()])].filter(plainId).map(id => {
    const r = rec.get(id) || {}, e = table[id] || {};
    const th = table[id] ? threadById(d, e.thread) : d.threads[r.thread] || null;
    const cwd = [e.cwd, lineDir(th)].find(c => c && typeof c === 'string' && !/[\u0000-\u001f\u007f]/.test(c)) || '';
    const resume = [e.resume, r.resume].find(x => RESUME.test(x || '')) || (AGENTS[e.agentKey] ? AGENTS[e.agentKey].resume(id) : resumeLink(id));
    return { id, thread: th ? th.id : null, agent: e.agent || r.agent || AGENT, title: e.title || r.title || '', bound: !!e.bound, ...(e.mergedFrom ? { merged: true } : {}), ...(e.role && e.role.name ? { role: e.role } : {}), last: Math.max(e.last || 0, r.last || 0), machine: [e.machine, r.machine].find(aName) || '', cwd, resume, command: `${cwd ? `cd ${q(cwd)} && ` : ''}${resume}` };
  }).sort((a, b) => b.last - a.last);
  // A session with no machine noted takes the machine whose sessions share its home folder (/Users/x, /home/x): its
  // folder says where it ran, and a resume command built as if it were here would not find it.
  const home = p => (/^\/(?:Users|home)\/[^/]+/.exec(p || '') || [''])[0], homes = new Map();
  for (const s of all) if (s.machine && home(s.cwd) && !homes.has(home(s.cwd))) homes.set(home(s.cwd), s.machine);
  for (const s of all) if (!s.machine && homes.has(home(s.cwd))) s.machine = homes.get(home(s.cwd));
  return tid ? all.filter(s => s.thread === tid) : all;
}

/**
 * Running sessions with their thread, title and the session that started them (from the
 * desktop app's records), plus `others`: sessions that started a running one but are not
 * running themselves, so each chain stays whole in the agent view.
 */
export function liveSessions(d, env = process.env) {
  const desk = desktopSessions(env);
  const sessions = listLive(env).map(s => {
    const k = desk.get(s.id) || {};
    const role = d.sessions && d.sessions[s.id] && d.sessions[s.id].role;
    const row = { ...s, ...sessionThread(d, s, env), title: s.title || k.title || '', parent: k.parent || null, desktopId: k.desktopId || null, ...(role ? { role } : {}) };
    // On a private line: that it runs and where, not what it was asked or last said (the live files hold both).
    if (isPrivate(d, row.thread) && !mayReadPrivate(env)) { for (const f of ['last', 'title', 'prompt', 'activity']) if (f in row) row[f] = ''; row.hidden = true; }
    return row;
  });
  const seen = new Set(sessions.map(s => s.id)), others = [];
  for (const s of sessions) {
    for (let p = s.parent; p && !seen.has(p); p = (desk.get(p) || {}).parent) {
      const k = desk.get(p);
      if (!k) break;
      seen.add(p);
      others.push({ id: p, title: k.title, parent: k.parent, status: 'off', agents: [], desktopId: k.desktopId || null });
    }
  }
  return { sessions, others };
}

/**
 * Forks a new thread from a record, or from a thread's newest record when `from` names a thread.
 * Same shape as forkFrom on the page: the new thread points at its parent and fork point, and
 * starts with a fork record whose parent is that point. Returns { thread, record }.
 */
export function forkThread(d, { from, name, agent = '' } = {}, env = process.env) {
  const cfg = readConfig(env);
  let c = Object.hasOwn(d.commits, from) ? d.commits[from] : null; // `__proto__` forked a record with no time
  if (!c) {
    const tid = resolveThreadRef(d, from);
    if (!tid) throw new Error(`No record or thread "${from}"`);
    c = lastCommit(d, tid);
    if (!c) throw new Error(`"${from}" has no records to fork from yet`);
  }
  const ptid = threadIdOf(d, c), pname = ptid === INBOX ? tr(cfg.lang, 'inbox') : d.threads[ptid].name;
  const thread = createThread(d, { name: String(name || '').trim() || tr(cfg.lang, 'branchDefault', pname), parent: ptid, forkOf: c.id, extra: ptid !== INBOX && d.threads[ptid].group ? { group: d.threads[ptid].group } : {} });
  const record = addCommit(d, { thread: thread.id, kind: 'fork', title: tr(cfg.lang, 'forkTitle', pname, c.title).slice(0, 120), parents: [c.id], ts: Math.max(Date.now(), c.ts + 1), agent });
  return { thread, record };
}

/**
 * Detaches a forked line: it becomes a line of its own, with no parent line and no fork point. Its fork record goes,
 * and the records after it start the line. take: a record on another line (the request that started this one, say)
 * moves over as the line's first record; the records after it on its old line follow on from the one before it.
 */
export function detachThread(d, { thread, take = '' }) {
  const tid = resolveThreadRef(d, thread), th = tid && tid !== INBOX && d.threads[tid];
  if (!th) throw new Error(`No thread "${thread}"`);
  if (!th.parent && !th.forkOf) throw new Error(`"${th.name}" is not a fork; it is a line of its own already`);
  const first = take && Object.hasOwn(d.commits, take) ? d.commits[take] : null;
  if (take && !first) throw new Error(`No record "${take}"`);
  if (first && threadIdOf(d, first) === tid) throw new Error(`"${first.title}" is on "${th.name}" already`);
  const old = th.parent, on = c => threadIdOf(d, c) === tid;
  const repoint = (from, to, which) => { for (const c of Object.values(d.commits)) if (which(c) && (c.parents || []).includes(from)) c.parents = [...new Set(c.parents.flatMap(p => (p === from ? to : [p])))]; };
  if (first) { repoint(first.id, first.parents || [], c => !on(c)); first.parents = []; first.thread = tid; }
  for (const c of Object.values(d.commits)) if (c.kind === 'fork' && on(c)) { delete d.commits[c.id]; repoint(c.id, first ? [first.id] : [], () => true); for (const t of Object.values(d.threads)) if (t.forkOf === c.id) t.forkOf = first ? first.id : null; }
  // Every record that pointed at the fork record, here or on another line (a merge made before anything was logged here, a fork of
  // this fork), and a line forked from it, now points at the record taken in, or at nothing.
  // Nothing on the line points back at the line it came from any more, but a merge from it.
  for (const c of Object.values(d.commits)) if (on(c) && c.kind !== 'merge' && c.parents) c.parents = c.parents.filter(p => !d.commits[p] || threadIdOf(d, d.commits[p]) !== old);
  th.parent = null; th.forkOf = null;
  return th;
}

// A session started without its line (not by dispatch) was put on a line made for its folder at its first prompt, before
// it called trace_bind: that line, holding nothing but this session's own records, goes, and its records go with the
// session. A line anything else is on (another session, a record not its own, a line forked or merged from it, a goal) stays.
function dropLeftLine(d, tid, sid, to) {
  const t = d.threads[tid];
  if (!t || t.status === 'merged' || t.goal || t.autopilot || (t.folders || []).length) return;
  if (Object.values(d.sessions || {}).some(s => s.id !== sid && s.thread === tid)) return;
  if (Object.values(d.threads).some(x => x.parent === tid || x.mergedInto === tid) || Object.values(d.edges || {}).some(e => e.from === tid || e.to === tid)) return;
  const cs = Object.values(d.commits).filter(c => c.thread === tid);
  if (cs.some(c => (c.session || c.fromSession) !== sid)) return;
  for (const c of cs) c.thread = to;
  delete d.threads[tid];
}

/**
 * Binds a running session to a thread (id or name; a new name creates the thread),
 * or unbinds it when thread is empty. Returns the thread, or null after unbinding.
 */
export function bindLiveSession(d, { sessionId, thread, agent }, env = process.env) {
  if (!sessionId) throw new Error('No session to bind; pass its id');
  let tid = null;
  if (thread) {
    tid = findThreadLoose(d, thread);
    if (tid === INBOX) throw new Error('A session goes on a thread, not the inbox');
    if (!tid) tid = createThread(d, { name: String(thread).trim() }).id;
  }
  const was = d.sessions[sessionId] && d.sessions[sessionId].thread;
  bindSession(d, sessionId, tid, env);
  if (tid && was && was !== tid) dropLeftLine(d, was, sessionId, tid);
  // The tools know who calls them; the hooks fill this in too, but they may not have run yet
  // (or at all, when Codex has not trusted them), and the line's session list needs it.
  const e = d.sessions[sessionId], ag = AGENTS[agent];
  if (e && ag && !e.agent) Object.assign(e, { agent: ag.name, agentKey: agent, resume: ag.resume(sessionId), machine: e.machine || readConfig(env).machine, last: Date.now() });
  return tid ? leadsTo(d, d.threads[tid]) : null; // a merged line's session is on the line it was merged into
}

/**
 * Puts one session on the canvas.
 * parsed: output of parseTranscript (may be null when only highlights are given).
 * Returns { thread, added, skipped }.
 */
export function captureSession(d, parsed, { sessionId, thread, separate = false, name, summary, highlights = [], detail = 'key', agent = 'Claude' } = {}, env = process.env) {
  const cfg = readConfig(env);
  // No session id: one 'manual' for every such capture made the second one's highlights "already there" (and its line
  // the first one's). Captures to the same line still share one, so sending the same one twice adds nothing.
  const sid = sessionId || (parsed && parsed.sessionId) || (thread || name ? hashId('manual-', String(thread || name)) : 'manual');
  const existing = Object.values(d.commits).filter(c => c.session === sid);
  const sessionTitle = name || (parsed && (parsed.title || (parsed.turns[0] && firstLine(parsed.turns[0].prompt, 60)))) || `Session ${sid.slice(0, 8)}`;

  // Pick the thread: an explicit one, the one this session already lives on, or a new line for it.
  let tid = null;
  if (thread) {
    tid = resolveThreadRef(d, thread);
    if (!tid) tid = createThread(d, { name: String(thread), key: null }).id;
  } else if (separate || !existing.length) {
    let t = Object.values(d.threads).find(x => x.key === `session:${sid}`);
    if (!t) {
      const from = existing.length ? existing.slice().sort((a, b) => a.ts - b.ts)[0] : null;
      const parentId = from ? threadIdOf(d, from) : null;
      const before = parentId ? Object.values(d.commits).filter(c => threadIdOf(d, c) === parentId && c.ts < from.ts && c.session !== sid).sort((a, b) => b.ts - a.ts)[0] : null;
      t = createThread(d, { name: sessionTitle, key: `session:${sid}`, parent: parentId && parentId !== INBOX ? parentId : null, forkOf: before ? before.id : null, note: parsed && parsed.cwd ? parsed.cwd : '' });
    }
    tid = t.id;
  } else {
    const counts = {};
    for (const c of existing) { const t = threadIdOf(d, c); counts[t] = (counts[t] || 0) + 1; }
    tid = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
  }
  if (separate) for (const c of existing) c.thread = tid;
  // A session's own line takes the name the agent gives it, replacing one made from the first prompt.
  if (name && d.threads[tid] && d.threads[tid].key === `session:${sid}`) d.threads[tid].name = String(name).slice(0, 120);

  const seenTitles = new Set(Object.values(d.commits).filter(c => c.session === sid).map(c => norm(c.title)));
  let added = 0, skipped = 0;
  // Each line's last record, kept across the turns: a scan of every record per turn held the lock 10 s for a 1000-turn
  // session on a 40000-record canvas. Git moments below move and drop records, so it starts over after each.
  const lastOf = new Map();
  const put = (id, rec) => {
    if (d.commits[id] || seenTitles.has(norm(rec.title))) { skipped++; return; }
    const c = addCommit(d, { thread: tid, ...rec, extra: { session: sid, ...(rec.extra || {}) } }, lastOf);
    delete d.commits[c.id]; c.id = id; d.commits[id] = c;
    seenTitles.add(norm(rec.title)); added++;
  };

  if (parsed && parsed.turns.length) {
    const root = parsed.cwd || '';
    const info = parsed.cwd ? repoInfo(parsed.cwd) : null;
    const links = [resumeLink(sid)];
    const roots = new Map(); // folder → its repository, so each commit records where it lives
    const rootOf = dir => { if (!roots.has(dir)) roots.set(dir, gitRoot(dir)); return roots.get(dir); };
    parsed.turns.forEach((t, i) => {
      const last = i === parsed.turns.length - 1;
      if (i === 0) put(hashId('c', `${sid}:${t.uuid}:prompt`), { kind: 'task', title: firstLine(t.prompt, 120), body: t.prompt.slice(0, 3000), agent: AGENT, ts: t.ts, links, extra: { actor: 'human' } });
      for (const g of t.git) {
        // Git moments go through the same writer as the hooks, keyed by their content.
        const made = [];
        logGitEvents(d, { ...g, repo: g.dir ? rootOf(g.dir) : null }, { info, cfg, sid, ts: g.ts, thread: () => d.threads[tid] || { id: tid }, made });
        lastOf.clear();
        for (const c of made) {
          delete d.commits[c.id];
          if (seenTitles.has(norm(c.title))) { skipped++; continue; }
          c.thread = tid; c.id = hashId('c', `${sid}:${c.title}`);
          if (d.commits[c.id]) { skipped++; continue; }
          d.commits[c.id] = c; seenTitles.add(norm(c.title)); added++;
        }
      }
      const acted = t.files.length > 0 || t.actions > 0;
      if (t.text && (detail === 'all' || acted || last)) {
        const files = t.files.map(f => rel(root, f));
        const body = (detail === 'all' && i > 0 ? `> ${firstLine(t.prompt, 300)}\n\n` : '') + turnBody(cfg.lang, t.text, files, t.todos);
        put(hashId('c', `${sid}:${t.uuid}:turn`), { kind: 'agent', title: headline(t.text) || tr(cfg.lang, 'turnChanged', files.length), body, agent: AGENT, ts: t.textTs || t.ts, links, extra: files.length ? { files: files.slice(0, 50), root } : {} });
      }
    });
  }

  const now = Date.now();
  highlights.forEach((h, i) => {
    if (!h || !String(h.title || '').trim()) return;
    const kind = ['idea', 'task', 'agent', 'decision', 'note'].includes(h.kind) ? h.kind : 'note';
    put(hashId('c', `${sid}:hl:${norm(h.title)}`), { kind, title: String(h.title).slice(0, 300), body: String(h.body || ''), links: Array.isArray(h.links) ? h.links : [], agent, ts: now + i, extra: { highlight: true } });
  });
  if (summary && String(summary).trim()) {
    put(hashId('c', `${sid}:summary:${norm(summary).slice(0, 200)}`), { kind: 'note', title: headline(summary, 120), body: String(summary), agent, ts: now + highlights.length + 1, links: [resumeLink(sid)], extra: { summary: true } });
  }
  return { thread: d.threads[tid] || { id: INBOX, name: 'Inbox' }, added, skipped, sessionId: sid };
}

/**
 * Merges any number of threads.
 * mode 'merge'   keeps every line and draws a merge into the target, like git.
 * mode 'combine' folds all records into the target and removes the source threads.
 * target may be an existing thread (id or name) or a new name.
 */
export function mergeThreads(d, { sources = [], target, newName, mode = 'merge' } = {}, env = process.env) {
  const cfg = readConfig(env);
  const srcIds = [];
  const missing = [];
  for (const ref of sources) {
    const id = resolveThreadRef(d, ref);
    if (!id || id === INBOX) missing.push(ref); else if (!srcIds.includes(id)) srcIds.push(id);
  }
  if (missing.length) throw new Error(`No thread named ${missing.map(m => `"${m}"`).join(', ')}`);
  let tid = target ? resolveThreadRef(d, target) : null;
  if (tid === INBOX) throw new Error('The inbox cannot be a merge target');
  const others = srcIds.filter(id => id !== tid);
  if (!others.length) throw new Error('Pick at least one thread other than the target');
  // A line already merged into the target is left out: merging it again only added a second merge record.
  const again = mode === 'combine' ? [] : others.filter(id => d.threads[id].status === 'merged' && d.threads[id].mergedInto === tid);
  const sids = others.filter(id => !again.includes(id));
  if (!sids.length) throw new Error(`${again.map(id => `"${d.threads[id].name}"`).join(', ')} ${again.length === 1 ? 'is' : 'are'} already merged into "${d.threads[tid].name}"`);
  if (tid && mode !== 'combine' && d.threads[tid].status === 'merged') {
    // A merged line is drawn inside the line it leads to: merged into, it would vanish with everything in it,
    // and when it leads to one of the sources the two would point at each other.
    const T = d.threads[tid], to = leadsTo(d, T);
    throw new Error(sids.includes(to.id) || to === T ? `"${T.name}" is merged into "${d.threads[T.mergedInto]?.name}": merging that into it would make a circle` : `"${T.name}" is merged into "${to.name}": merge into that line instead`);
  }
  if (!tid) {
    const nm = String(newName || target || srcIds.map(id => d.threads[id].name).join(' + ')).slice(0, 120);
    const first = d.threads[srcIds[0]];
    // Lines of one group stay in it: the new line takes the group they share.
    const groups = new Set(srcIds.map(id => d.threads[id].group || ''));
    tid = createThread(d, { name: nm, extra: { madeByMerge: true, ...(groups.size === 1 && !groups.has('') ? { group: [...groups][0] } : {}) } }).id;
    if (first) { d.threads[tid].x = (first.x || 0) + 300; d.threads[tid].y = first.y || 0; }
  }
  const names = sids.map(id => d.threads[id].name);

  if (mode === 'combine') {
    for (const c of Object.values(d.commits)) if (sids.includes(c.thread)) c.thread = tid;
    for (const t of Object.values(d.threads)) {
      if (sids.includes(t.parent)) t.parent = t.id === tid ? null : tid;
      if (sids.includes(t.mergedInto)) t.mergedInto = tid;
    }
    const seen = new Set();
    for (const e of Object.values(d.edges)) {
      if (sids.includes(e.from)) e.from = tid;
      if (sids.includes(e.to)) e.to = tid;
      const k = `${e.from}>${e.to}:${e.label}`;
      if (e.from === e.to || seen.has(k)) delete d.edges[e.id]; else seen.add(k);
    }
    const t = d.threads[tid];
    absorb(t, sids.map(id => d.threads[id]));
    for (const id of sids) delete d.threads[id];
    const note = tr(cfg.lang, 'combinedFrom', names.join(', '));
    t.note = t.note ? `${t.note}\n${note}` : note;
    if (t.status === 'merged') { t.status = 'active'; t.mergedInto = null; }
  } else {
    for (const id of sids) {
      const src = d.threads[id];
      const srcTip = lastCommit(d, id), tip = lastCommit(d, tid);
      addCommit(d, { thread: tid, kind: 'merge', title: tr(cfg.lang, 'merged', src.name), parents: [tip && tip.id, srcTip && srcTip.id].filter(Boolean), ts: Math.max(Date.now(), srcTip ? srcTip.ts + 1 : 0), extra: { mergeOf: id } });
      // What undoing the merge puts back (unmergeThread): a merged line takes its target's group (settleMerged).
      src.mergedPrev ||= { status: src.status === 'merged' ? 'active' : src.status || 'active', group: src.group || '' };
      src.status = 'merged'; src.mergedInto = tid;
    }
  }
  return { target: d.threads[tid], sources: names, mode, ...(again.length ? { already: again.map(id => d.threads[id].name) } : {}) };
}

/**
 * Undoes a merge that kept the line: the line is as it was before (status, group, not merged into anything), its
 * merge record is gone from the target, and a target the merge itself made goes too once nothing is left on it.
 * Its sessions and open to-dos come back with the next write (settleMerged).
 */
export function unmergeThread(d, ref) {
  const id = resolveThreadRef(d, ref), t = d.threads[id];
  if (!t || !(t.mergedInto || t.status === 'merged')) throw new Error(`"${ref}" is not a merged line`);
  const into = d.threads[t.mergedInto], prev = t.mergedPrev;
  for (const c of Object.values(d.commits)) {
    if (c.kind !== 'merge' || c.mergeOf !== id) continue;
    for (const x of Object.values(d.commits)) if ((x.parents || []).includes(c.id)) x.parents = x.parents.flatMap(p => (p === c.id ? (c.parents || []).slice(0, 1) : [p]));
    // A line forked from the merge record (the target's newest record just after the merge) branches from the record before it.
    for (const x of Object.values(d.threads)) if (x.forkOf === c.id) x.forkOf = (c.parents || [])[0] || null;
    delete d.commits[c.id];
  }
  t.status = (prev && prev.status) || 'active'; t.mergedInto = null;
  if (prev) { if (prev.group) t.group = prev.group; else delete t.group; }
  delete t.mergedPrev;
  // What followed a source onto the target (open to-dos, settleMerged) goes back with it, so it does not count as the target's own.
  const stays = c => c.thread === into.id && !(d.threads[c.movedFrom] && leadsTo(d, d.threads[c.movedFrom]).id !== into.id);
  // A goal or a note the person wrote on the target is theirs: the line stays for it.
  const written = into && [into.goal, into.note].some(v => String(v || '').trim());
  if (into && into.madeByMerge && !written && !Object.values(d.commits).some(stays) && !Object.values(d.threads).some(x => x.mergedInto === into.id || x.parent === into.id)) delete d.threads[into.id];
  return { thread: t, from: into && d.threads[into.id] ? into : null };
}

/**
 * Merges another Trace Canvas data set (an export, or data.json from another machine).
 * Threads with the same id, the same key (repository/branch or session) or, without a key,
 * the same name are treated as one line.
 */
export function mergeDataset(d, incoming) {
  checkImport(incoming);
  const src = { threads: [], commits: [], edges: [] };
  for (const col of COLS) {
    const v = incoming && incoming[col];
    src[col] = Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [];
  }
  const map = new Map();
  const added = new Set();
  let threads = 0, commits = 0, edges = 0;
  for (const t of src.threads) {
    if (!t || !t.id) continue;
    const same = d.threads[t.id] ? t.id : (Object.values(d.threads).find(x => (t.key && x.key === t.key) || (!t.key && !x.key && norm(x.name) === norm(t.name))) || {}).id;
    if (same) { map.set(t.id, same); continue; }
    const placed = createThread(d, { name: t.name });
    delete d.threads[placed.id];
    d.threads[t.id] = { ...shapeDoc(t), x: placed.x, y: placed.y };
    map.set(t.id, t.id); added.add(t.id); threads++;
  }
  const mapT = id => (id && id !== INBOX ? map.get(id) || (d.threads[id] ? id : null) : id);
  for (const id of added) {
    const t = d.threads[id];
    t.parent = mapT(t.parent) || null;
    t.mergedInto = mapT(t.mergedInto) || null;
  }
  for (const c of src.commits) {
    if (!c || !c.id || d.commits[c.id]) continue;
    // A record from a file is data from outside: its time is a number and its title text, as every reader of the canvas expects.
    d.commits[c.id] = { ...c, ts: parseTs(c.ts), title: String(c.title ?? ''), thread: c.thread === INBOX ? INBOX : (mapT(c.thread) || INBOX), ...(c.mergeOf ? { mergeOf: mapT(c.mergeOf) } : {}) };
    commits++;
  }
  const have = new Set(Object.values(d.edges).map(e => `${e.from}>${e.to}:${e.label}`));
  for (const e of src.edges) {
    if (!e || !e.id) continue;
    const from = mapT(e.from), to = mapT(e.to);
    const k = `${from}>${to}:${e.label}`;
    if (!from || !to || from === to || d.edges[e.id] || have.has(k)) continue;
    d.edges[e.id] = { ...shapeDoc(e), from, to }; have.add(k); edges++;
  }
  return { threads, commits, edges, unified: [...map.entries()].filter(([a, b]) => a !== b).length };
}

// What to find again on a finished line: starred records, its wrap-up, and records that link a file (not a session's own turn
// records). Starred first, // then the latest. (The page's History wall uses the same rule.)
export const keyRecords = cs => cs.filter(c => c.starred || (c.kind === 'note' && /^(收尾总结：|Wrap-up: )/.test(c.title)) || (!c.session && (c.links || []).some(l => /^~?\//.test(l))))
  .sort((a, b) => !!b.starred - !!a.starred || b.ts - a.ts).slice(0, 5);
export function listThreads(d, { query, includeDone = true, limit = 8 } = {}) {
  // A query matches by words (for Chinese, character pairs: precedents' terms), so "where did this come up" finds a
  // record that says it in other words. Each word weighs by how rare it is on the canvas ("DURIP" in 48 records
  // against "待办" in 1,100), so the words a question is asked with do not outvote the one that names the thing;
  // a record scores the weight of the query's words it holds, the ones in its title twice.
  const q = norm(query), qt = q ? [...terms(q)] : [], all = Object.values(d.commits);
  const tOf = new Map(), df = new Map();
  if (q) for (const c of all) { const t = terms(`${c.title} ${c.body || ''}`); tOf.set(c, t); for (const w of qt) if (t.has(w)) df.set(w, (df.get(w) || 0) + 1); }
  const w8 = w => { const n = df.get(w) || 0; return Math.log(1 + (all.length - n + 0.5) / (n + 0.5)); };
  const has = t => { let n = 0; for (const w of qt) if (t.has(w)) n += w8(w); return n; };
  const score = c => { const s = has(tOf.get(c)); return s ? s + has(terms(c.title)) : 0; }; // a title's words are read only for a record that holds any
  const by = {};
  for (const c of Object.values(d.commits)) (by[threadIdOf(d, c)] ||= []).push(c);
  const rows = [{ id: INBOX, name: 'Inbox', status: 'active' }, ...Object.values(d.threads).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))]
    .filter(t => includeDone || !['done', 'merged'].includes(t.status))
    .map(t => {
      const cs = (by[t.id] || []).sort((a, b) => a.ts - b.ts);
      const hits = q ? cs.map(c => ({ c, s: score(c) })).filter(x => x.s > 0).sort((a, b) => b.s - a.s || b.c.ts - a.c.ts) : [];
      const best = hits.length ? hits[0].s : 0;
      return {
        // The line's own name (and its earlier names) counts twice: "the DURIP line's to-dos" is about that line.
        ...(q ? { _s: best + 2 * has(terms(`${t.name} ${(t.aliases || []).join(' ')}`)) + (norm(t.name).includes(q) ? 1 : 0) } : {}),
        id: t.id, name: t.name, ...(t.group ? { group: t.group } : {}), status: t.status || 'active', records: cs.length,
        lastUpdate: cs.length ? new Date(cs[cs.length - 1].ts).toISOString() : null,
        ...(cs.some(c => c.session) ? { sessions: new Set(cs.map(c => c.session).filter(Boolean)).size } : {}),
        ...(t.parent ? { forkedFrom: (d.threads[t.parent] || {}).name || 'Inbox' } : {}),
        ...(t.mergedInto ? { mergedInto: (d.threads[t.mergedInto] || {}).name } : {}),
        // An archived line is off the canvas: its key records say where its outputs are without reading the whole line.
        ...(t.archived ? { archived: new Date(t.archived).toISOString() } : {}),
        ...(t.archived && !q ? { key: keyRecords(cs).map(c => ({ id: c.id, title: c.title.slice(0, 120), ...(c.links && c.links.length ? { links: c.links } : {}) })) } : {}),
        // matches: the records holding at least half of what the best one holds; hits: the closest three, to read with trace_read_thread (ids).
        ...(q ? { matches: hits.filter(x => 2 * x.s >= best).length, hits: hits.slice(0, 3).map(x => ({ id: x.c.id, kind: x.c.kind, title: x.c.title.slice(0, 120) })) } : {}),
        latest: cs.length ? cs[cs.length - 1].title.slice(0, 80) : '',
      };
    });
  // ponytail: the closest `limit` lines, every record's words read again on every search; keep them between searches if a canvas outgrows it (see CHANGELOG for the measured times).
  return q ? rows.filter(r => r._s > 0).sort((a, b) => b._s - a._s).slice(0, limit).map(({ _s, ...r }) => r) : rows;
}

// A command run on another machine over ssh (machine names are the ssh aliases), in the user's login shell there:
// ssh alone runs it with a bare PATH (/usr/bin:/bin), without claude, codex or node.
export { remote };
// Dispatched to another machine: it runs there in tmux session tc-<id> (a new one by its first to-do, a resumed one by
// its session), started by launchRow; command stays the plain ssh -t, for a person to run by hand.
// Here too an agent starts in a detached tmux session (tc-<id>), so it runs with nobody at this computer (asked from the
// phone, over ssh) and keeps going when its window closes; a window attached to it opens where there is a desktop.
const hereRun = (cmd, id) => ({ command: cmd, tmux: { machine: '', name: tmuxName(id), cmd, attach: `tmux attach -t ${tmuxName(id)}` } });
const awayRun = (machine, cmd, id) => ({ command: remote(machine, cmd), tmux: { machine, name: tmuxName(id), cmd, attach: remote(machine, `tmux attach -t ${tmuxName(id)}`) } });
// A line's sessions with their live status ('off' when not running).
/**
 * True when a Claude Code session of this machine can no longer be resumed: its project's folder of conversations is
 * there and its own file is not, there or under any other project (`claude --resume` answers "No conversation found").
 * ponytail: Claude Code only, and only while the project's folder exists; a Codex session is not judged (then the
 * resume command is offered as before). A session whose working folder is gone: lineAgent passes it over.
 */
export function conversationGone(s, env = process.env) {
  if (!s || !s.cwd || !/^claude --resume /.test(s.resume || '') || (s.machine && s.machine !== readConfig(env).machine)) return false;
  const dir = path.join(projectsRoot(env), s.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  if (!fs.existsSync(dir) || fs.existsSync(path.join(dir, s.id + '.jsonl'))) return false;
  return !findTranscript({ sessionId: s.id }, env);
}
export function threadSessions(d, tid, env = process.env) {
  const live = new Map(listLive(env).map(s => [s.id, s])), me = readConfig(env).machine;
  return sessionList(d, tid).map(s => {
    const l = live.get(s.id), cwd = s.cwd || (l && l.cwd) || '', here = `${cwd ? `cd ${q(cwd)} && ` : ''}${s.resume}`;
    // Another machine's session resumes there, over ssh and in tmux (machine names are the ssh aliases).
    // Its conversation is gone: a new session in its folder, on its line, in place of a resume that cannot work.
    const gone = !l && conversationGone({ ...s, cwd }, env);
    const bind = s.thread && s.thread !== INBOX && plainId(s.thread) ? `TRACE_CANVAS_THREAD=${s.thread} ` : '';
    if (gone) return { ...s, status: 'off', cwd, away: false, gone: true, command: `cd ${q(cwd)} && ${bind}claude` };
    // On a machine that is no host name it cannot be resumed from here: no command (it threw, and every session list with it).
    const away = !!(s.machine && s.machine !== me);
    return { ...s, status: l ? l.status : 'off', cwd, away, command: !away ? here : isMachine(s.machine) ? resumeThere(s.machine, here, s.id) : '' };
  });
}

// A record's text in a line's listing: its first 600 characters, and when more was cut, how much and how to read it all
// (it was cut silently: an agent read "Per datase" where the scores were, and had no way to the rest).
const cutBody = c => { const a = [...c.body]; return a.length > 600 ? `${a.slice(0, 600).join('')}… [cut: ${a.length - 600} more characters; read it in full with trace_read_thread, ids ["${c.id}"]]` : c.body; };
/** ids: only these records of the line, each with its whole text (limit does not apply). */
export function readThread(d, ref, { limit = 50, ids = null } = {}, env = process.env) {
  const id = findThreadLoose(d, ref);
  if (!id) throw new Error(`No thread named "${ref}"`);
  const t = id === INBOX ? { id: INBOX, name: 'Inbox', status: 'active' } : d.threads[id];
  const cs = Object.values(d.commits).filter(c => threadIdOf(d, c) === id).sort((a, b) => a.ts - b.ts), recs = ids ? cs.filter(c => ids.includes(c.id)) : cs.slice(-limit);
  // The session a record was logged in, with the command that resumes it (it may work on another line).
  const resume = recs.some(c => c.fromSession) ? new Map(threadSessions(d, null, env).map(s => [s.id, s.command])) : null;
  // A linked file that is not on this machine: where it is now by the places on record (moved, a backup here, or a
  // folder on another machine such as the NAS through bsuperstation), so an agent can find it.
  const anyPlace = placesOf(d).length > 0, me = readConfig(env).machine || '';
  const whereNow = c => { if (!anyPlace) return null; const m = c.machine || ((d.sessions || {})[c.session] || {}).machine || me, out = [];
    for (const l of c.links || []) { const p = String(l).trim(); if (!/^[/~]/.test(p) || /\s/.test(p) || fs.existsSync(p.replace(/^~(?=\/|$)/, os.homedir()))) continue;
      const here = findCopy(d, p, m, env), far = here ? null : elsewhere(d, p, m, env)[0];
      if (here) out.push({ link: p, [here.role === 'moved' ? 'now' : 'backup']: here.file }); else if (far) out.push({ link: p, [far.role === 'moved' ? 'now' : 'backup']: far.file, on: far.on }); }
    return out.length ? out : null; };
  return {
    id: t.id, name: t.name, ...(t.group ? { group: t.group } : {}), status: t.status, goal: goalOf(t), note: t.note || '', total: cs.length,
    sessions: threadSessions(d, id, env).slice(0, 10).map(s => ({ id: s.id, agent: s.agent, title: s.title, status: s.status, last: new Date(s.last).toISOString(), resume: s.command })),
    records: recs.map(c => ({ id: c.id, at: new Date(c.ts).toISOString(), kind: c.kind, title: c.title, ...(c.body ? { body: ids ? c.body : cutBody(c) } : {}), ...(c.agent ? { agent: c.agent } : {}), ...(c.session ? { session: c.session } : {}), ...(c.fromSession ? { from: { session: c.fromSession, ...(resume.get(c.fromSession) ? { resume: resume.get(c.fromSession) } : {}) } } : {}), ...(c.gitCommit ? { commit: c.gitCommit, ...(c.repo ? { repo: c.repo } : {}) } : {}), ...(c.links && c.links.length ? { links: c.links } : {}), ...((w => (w ? { where: w } : {}))(whereNow(c))) })),
  };
}
