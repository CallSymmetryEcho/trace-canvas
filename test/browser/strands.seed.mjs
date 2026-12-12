import { mutate, createThread, addCommit } from '../../src/store.mjs';
import { setRole } from '../../src/roles.mjs';
// A line three agents work on (the main agent, a writer, a blind reviewer), a coordinator on a line of its own, and
// records the person wrote: a real case (12/11), small.
mutate(d => {
  const now = Date.now(), at = n => now - (20 - n) * 60000;
  const line = createThread(d, { name: 'Audit' }), desk = createThread(d, { name: 'Desk' });
  for (const [sid, role] of [['main0000', '主力'], ['writ0000', '写稿：写报告'], ['revi0000', '盲审：只审不改']]) { d.sessions[sid] = { id: sid, agent: 'Claude Code', thread: line.id, machine: 'verify', last: now }; setRole(d, sid, role); }
  d.sessions.coor0000 = { id: 'coor0000', agent: 'Claude Code', thread: desk.id, machine: 'verify', last: now };
  const log = (n, title, extra = {}, kind = 'agent') => addCommit(d, { thread: line.id, kind, title, ts: at(n), agent: 'Claude Code', extra });
  addCommit(d, { thread: line.id, kind: 'note', title: 'Bin: audit the year', ts: at(1) }); // the person
  log(2, 'Plan the audit', { fromSession: 'main0000' }, 'decision');
  addCommit(d, { thread: line.id, kind: 'task', title: 'Write the report', ts: at(3), agent: 'dawn', extra: { role: '写稿' } });
  log(4, 'Draft 1', { fromSession: 'writ0000' });
  log(5, 'Review of draft 1', { fromSession: 'revi0000' });
  addCommit(d, { thread: line.id, kind: 'note', title: 'Coordinator: carry on', ts: at(6), agent: 'Claude Code', extra: { fromSession: 'coor0000' } });
  log(7, 'Draft 2', { fromSession: 'writ0000' });
  log(8, 'Review of draft 2', { fromSession: 'revi0000' });
  log(9, 'Merge the numbers', { session: 'main0000' });
  d.sessions.peer0000 = { id: 'peer0000', agent: 'Codex', thread: desk.id, machine: 'verify', last: now };
  for (const [n, title, sid] of [[1, 'Desk peer note', 'peer0000'], [3, 'Desk decision', 'coor0000'], [4, 'Desk summary', 'coor0000']]) {
    addCommit(d, { thread: desk.id, kind: 'agent', title, ts: at(n), extra: { fromSession: sid } });
  }
  for (let n = 0; n < 16; n++) {
    const id = 'resumed-' + n;
    d.sessions[id] = { id, agent: 'Codex', thread: desk.id, machine: 'verify', last: now };
    addCommit(d, { thread: desk.id, kind: 'agent', title: 'Desk session ' + n, ts: at(5) + n, extra: { fromSession: id } });
  }
  addCommit(d, { thread: desk.id, kind: 'note', title: 'Desk note', ts: at(2), agent: 'dawn' });
});
