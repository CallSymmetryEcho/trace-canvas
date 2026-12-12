import { mutate, createThread, addCommit } from '../../src/store.mjs';
// A line with a fork and a few records: something to watch on a phone stood up as a status screen.
mutate(d => {
  const a = createThread(d, { name: 'Paper' });
  const at = addCommit(d, { thread: a.id, kind: 'decision', title: 'Split the review off', ts: Date.now() - 6000 });
  addCommit(d, { thread: a.id, kind: 'note', title: 'Draft 2 written', ts: Date.now() - 5000 });
  const f = createThread(d, { name: 'Review', extra: { parent: a.id, forkOf: at.id } });
  addCommit(d, { thread: f.id, kind: 'agent', title: 'Blind review, round 1', ts: Date.now() - 4000 });
});
