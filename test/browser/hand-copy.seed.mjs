import { mutate, createThread, addCommit } from '../../src/store.mjs';
// A line "Trip" with one open to-do handed to Claude Code.
mutate(d => { const t = createThread(d, { name: 'Trip' }); addCommit(d, { thread: t.id, kind: 'task', title: 'Book the train', extra: { assignee: 'claude' } }); });
// A finished project "Past": one archived line with a decision, for History's "Open the branch view".
mutate(d => { const t = createThread(d, { name: 'Old line', extra: { group: 'Past', status: 'done', archived: Date.now() } }); addCommit(d, { thread: t.id, kind: 'decision', title: 'Kept the plan' }); });
