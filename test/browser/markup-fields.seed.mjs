import fs from 'node:fs';
import path from 'node:path';
import { mutate, createThread, addCommit } from '../../src/store.mjs';
// Fields the page puts into markup unescaped (a line's colour and place, a record's kind, a research run's version), as
// another machine's sync file or an import could carry them: markup in them must not run.
const P = tag => `x"><img src=x onerror="(window.__xss=window.__xss||[]).push('${tag}')">`;
mutate(d => {
  const a = createThread(d, { name: 'Coloured' }); a.color = P('color');
  const b = createThread(d, { name: 'Placed' }); b.x = P('x'); b.y = 40;
  addCommit(d, { thread: a.id, kind: 'task', title: 'Kind' }).kind = P('kind');
  // A name in a quoted attribute (title="…"), and a place that starts as a number.
  const n = createThread(d, { name: 'Named" data-xss="name' }); addCommit(d, { thread: n.id, kind: 'note', title: 'Titled" data-xss="title' });
  const c = createThread(d, { name: 'Numbered' }); c.x = '10' + P('x10'); c.y = 80; addCommit(d, { thread: c.id, kind: 'note', title: 'n' });
  const r = addCommit(d, { thread: b.id, kind: 'note', title: 'Research', extra: { research: { question: 'q', runs: [{ workbench: 'claude', mode: 'single', version: P('version'), url: 'javascript:window.__xss=1' }] } } });
  r.links = ['javascript:(window.__xss=window.__xss||[]).push(1)', 'https://example.invalid/ok']; // only a web address is a link
  r.research = r.research || { question: 'q', runs: [{ workbench: 'claude', mode: 'single', version: P('version'), url: 'javascript:window.__xss=1' }] };
  r.research.runs.push({ name: 'An older run', url: 'javascript:(window.__xss=window.__xss||[]).push(2)' }); // a run entered by hand: its address
  // An SVG a record links: the page shows it from a data: URL (no origin), never a blob: URL of the page's own.
  const svg = path.join(process.env.HOME, 'fig.svg');
  fs.mkdirSync(process.env.HOME, { recursive: true }); fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  addCommit(d, { thread: a.id, kind: 'note', title: 'Figure' }).links = [svg];
});
