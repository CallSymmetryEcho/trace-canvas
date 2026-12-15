import { mutate, createThread, addCommit } from '../../src/store.mjs';
// A line "Project", a private line "Project data" forked from it (records, one of them a note of what was sent out),
// and on "Project" a to-do given to the local model.
mutate(d => {
  const p = createThread(d, { name: 'Project' }), s = createThread(d, { name: 'Project data', parent: p.id });
  s.private = true;
  addCommit(d, { thread: p.id, kind: 'note', title: 'The plan for the week' });
  addCommit(d, { thread: p.id, kind: 'task', title: 'Tidy the figure folder', extra: { assignee: 'local' } });
  addCommit(d, { thread: s.id, kind: 'note', title: 'Result: mean speed 70.26 after 3 outliers', agent: 'Local model' });
  addCommit(d, { thread: s.id, kind: 'note', title: 'Sent out (report): Analysis finished', body: 'Method: MAD per group. Output: result.md', agent: 'Local model', extra: { sentOut: 'x' } });
  addCommit(d, { thread: s.id, kind: 'task', title: 'Analyse the rotation data', extra: { assignee: 'local' } });
});
