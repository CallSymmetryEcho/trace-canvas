import { mutate, createThread, addCommit } from '../../src/store.mjs';
// Fields the page puts into markup unescaped (a line's colour and place, a record's kind, a research run's version), as
// another machine's sync file or an import could carry them: markup in them must not run.
const P = tag => `x"><img src=x onerror="(window.__xss=window.__xss||[]).push('${tag}')">`;
mutate(d => {
  const a = createThread(d, { name: 'Coloured' }); a.color = P('color');
  const b = createThread(d, { name: 'Placed' }); b.x = P('x'); b.y = 40;
  addCommit(d, { thread: a.id, kind: 'task', title: 'Kind' }).kind = P('kind');
  const r = addCommit(d, { thread: b.id, kind: 'note', title: 'Research', extra: { research: { question: 'q', runs: [{ workbench: 'claude', mode: 'single', version: P('version'), url: 'javascript:window.__xss=1' }] } } });
  r.research = r.research || { question: 'q', runs: [{ workbench: 'claude', mode: 'single', version: P('version'), url: 'javascript:window.__xss=1' }] };
});
