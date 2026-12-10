import { mutate, ensureThread, addCommit } from '../../src/store.mjs';
// One open to-do: the person edits its body on the page while an agent marks it done.
mutate(d => { addCommit(d, { thread: ensureThread(d, 'Race').id, kind: 'task', title: 'Write the summary' }); });
