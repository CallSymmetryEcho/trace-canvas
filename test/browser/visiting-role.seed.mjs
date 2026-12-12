import { mutate, createThread, addCommit } from '../../src/store.mjs';
import { setRole } from '../../src/roles.mjs';
// A coordinator whose role was given on its own line (統筹, the first mark there) writes on a line whose reviewer
// took the first mark of that line: the same mark, picked in two families (video 47, 12/12).
mutate(d => {
  const now = Date.now(), video = createThread(d, { name: 'Video' }), desk = createThread(d, { name: 'Desk' });
  d.sessions.revi0000 = { id: 'revi0000', agent: 'Claude Code', thread: video.id, machine: 'verify', last: now }; setRole(d, 'revi0000', '盲审：只审不改', { mark: 'square/blue' });
  d.sessions.coor0000 = { id: 'coor0000', agent: 'Claude Code', thread: desk.id, machine: 'verify', last: now }; setRole(d, 'coor0000', '统筹：派活', { mark: 'square/blue' }); // as picked before marks avoided other lines' roles
  addCommit(d, { thread: video.id, kind: 'agent', title: 'Review here', ts: now - 3000, extra: { fromSession: 'revi0000' } });
  addCommit(d, { thread: video.id, kind: 'note', title: 'Visit here', ts: now - 2000, extra: { fromSession: 'coor0000' } });
  addCommit(d, { thread: desk.id, kind: 'note', title: 'At home', ts: now - 1000, extra: { fromSession: 'coor0000' } });
});
