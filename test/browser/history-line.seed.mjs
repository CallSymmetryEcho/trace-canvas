import { mutate, createThread, addCommit } from '../../src/store.mjs';
// A project in History: its one line done and archived (a real case, 12/11), and a line still in the workspace.
mutate(d => {
  const site = createThread(d, { name: 'Homepage', extra: { group: 'Side projects' } });
  addCommit(d, { thread: site.id, kind: 'decision', title: 'Host it on the NAS', ts: Date.now() - 5000 });
  addCommit(d, { thread: site.id, kind: 'note', title: 'Wrap-up: Homepage', ts: Date.now() - 4000 });
  Object.assign(site, { status: 'done', archived: Date.now() - 3000 });
  addCommit(d, { thread: createThread(d, { name: 'Work' }).id, kind: 'note', title: 'Still going' });
});
