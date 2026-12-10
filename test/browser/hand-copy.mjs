// Browser regression (npm run test:browser): Goals' "copy the command" button. The server writes the command; when the
// server fails, the page says why and copies nothing (it used to copy its own, which may start in another folder).
import assert from 'node:assert/strict';
const [url] = process.argv.slice(2), CDP = process.env.CDP_PORT || 9333;
const v = await (await fetch('http://127.0.0.1:' + CDP + '/json/new?about:blank', { method: 'PUT' })).json();
const ws = new WebSocket(v.webSocketDebuggerUrl); let id = 0; const pend = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => ws.onopen = r);
const call = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async x => (await call('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true })).result.result?.value;
const wait = ms => new Promise(r => setTimeout(r, ms));
await call('Page.enable'); await call('Page.navigate', { url }); await wait(3000);
// What the page copies is recorded instead of going to a clipboard.
await ev(`(() => { window.copied = []; const rec = t => { window.copied.push(t); return Promise.resolve(); };
  try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: rec }, configurable: true }); } catch { navigator.clipboard.writeText = rec; }
  document.execCommand = () => { const a = document.activeElement; window.copied.push(a && a.value); return true; }; })()`);
const press = async () => { await ev(`document.querySelector('[data-hand]').click()`); await wait(800); return ev(`({ copied: window.copied.slice(), toast: document.querySelector('#toast').hidden ? '' : document.querySelector('#toast').textContent })`); };
await ev(`document.querySelector('#goals-btn').click()`); await wait(600);
const ok = await press();
assert.equal(ok.copied.length, 1); assert.match(ok.copied[0], /TRACE_CANVAS_THREAD=.*claude /);
// The server answers with an error: the reason shows, nothing more is copied.
await ev(`(() => { const f = window.fetch; window.fetch = (u, o) => (String(u).startsWith('/api/hand') ? Promise.resolve(new Response(JSON.stringify({ error: 'No such to-do' }), { status: 400 })) : f(u, o)); })()`);
const bad = await press();
assert.equal(bad.copied.length, 1, 'nothing copied when the server fails'); assert.match(bad.toast, /No such to-do/);
// The server does not answer at all.
await ev(`(() => { const f = window.fetch; window.fetch = (u, o) => (String(u).startsWith('/api/hand') ? Promise.reject(new TypeError('Failed to fetch')) : f(u, o)); })()`);
const down = await press();
assert.equal(down.copied.length, 1); assert.match(down.toast, /Failed to fetch/);
// The reader offers the file it shows as a download, named as the file.
await ev(`(() => { const f = window.fetch; window.fetch = (u, o) => (String(u).startsWith('/api/md') ? Promise.resolve(new Response(JSON.stringify({ text: '# Hi' }), { headers: { 'content-type': 'application/json' } })) : f(u, o));
  window.saved = []; HTMLAnchorElement.prototype.click = function () { window.saved.push([this.download, this.href.slice(0, 5)]); }; })()`);
await ev(`(() => { const b = document.createElement('button'); b.dataset.act = 'read-file'; b.dataset.path = '/x/report.md'; b.id = 'rf'; document.querySelector('#detail').append(b); b.click(); })()`); await wait(500);
const dl = await ev(`(() => { const b = document.querySelector('#sheet-dl'), shown = !b.hidden; b.click(); return { shown, title: document.querySelector('#sheet-title').textContent, saved: window.saved }; })()`);
assert.deepEqual(dl, { shown: true, title: 'report.md', saved: [['report.md', 'blob:']] });
// The Live strip is one order across machines: needs you, working, idle; in each the latest to move first.
await call('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const f = window.fetch, s = (id, status, lastSeen, more) => ({ id, status, lastSeen, title: id, agents: [], threadId: null, ...more });
  window.fetch = (u, o) => (String(u).startsWith('/api/live') ? Promise.resolve(new Response(JSON.stringify({ sessions: [s('here-work-old', 'working', 10), s('here-idle', 'idle', 99)],
    away: [{ machine: 'mac', sessions: [s('mac-wait', 'waiting', 5, { away: true, machine: 'mac' }), s('mac-work-new', 'working', 50, { away: true, machine: 'mac' })] }] }), { headers: { 'content-type': 'application/json' } })) : f(u, o)); })()` });
await call('Page.navigate', { url }); await wait(3000);
const live = await ev(`[...document.querySelectorAll('#live-bar [data-sid]')].map(b => b.dataset.sid)`);
assert.deepEqual(live, ['mac-wait', 'mac-work-new', 'here-work-old', 'here-idle']);
// The Agent view's trees follow the same order, top to bottom.
await ev(`document.querySelector('#tab-agents').click()`); await wait(600);
const trees = await ev(`[...document.querySelectorAll('.ag-session[data-sid]')].sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top)).map(n => n.dataset.sid)`);
assert.deepEqual(trees, live);
// History: a plaque opens its project as it was, in the Branches view: the archived line is drawn and its record opens
// as on any line; nothing is unarchived, and going back leaves the workspace without it.
const gitText = `document.querySelector('#view-git').textContent`, banner = `(document.querySelector('#focus-banner').hidden ? '' : document.querySelector('#focus-banner').textContent)`;
await ev(`document.querySelector('#hist-btn').click()`); await wait(500);
await ev(`document.querySelector('[data-hist-open]').click()`); await wait(800);
const peek = await ev(`({ marked: document.body.classList.contains('hist-peek'), cap: getComputedStyle(document.querySelector('#capture')).display, wall: !document.querySelector('#history').hidden, git: !document.querySelector('#view-git').hidden, old: ${gitText}.includes('Kept the plan'), trip: ${gitText}.includes('Book the train'), banner: ${banner} })`);
assert.deepEqual([peek.wall, peek.git, peek.old, peek.trip, peek.marked, peek.cap], [false, true, true, false, true, 'none']); // it looks its part: marked, and no capture box assert.match(peek.banner, /Past/);
await ev(`document.querySelector('#peek-back').click()`); await wait(500);
await ev(`document.querySelector('#hist-btn').click()`); await wait(600);
const back = await ev(`fetch('/api/data').then(r => r.json()).then(d => ({ archived: Object.values(d.threads).filter(t => t.archived).map(t => t.name), old: ${gitText}.includes('Kept the plan'), banner: ${banner}, marked: document.body.classList.contains('hist-peek') }))`);
assert.deepEqual(back, { archived: ['Old line'], old: false, banner: '', marked: false });
// Jump to (a record's panel): the Branches view shows that record's row, marked, also when its line is archived and
// so not drawn otherwise; nothing is unarchived, and picking another record ends it.
await ev(`(() => { if (!document.querySelector('#history').hidden) document.querySelector('#hist-btn').click(); document.querySelector('#tab-canvas').click(); })()`); await wait(500);
const spot = await ev(`fetch('/api/data').then(r => r.json()).then(async d => { const c = Object.values(d.commits).find(x => x.title === 'Kept the plan');
  const b = document.createElement('button'); b.dataset.act = 'locate'; b.dataset.cid = c.id; document.querySelector('#detail').append(b); b.click(); await new Promise(r => setTimeout(r, 600));
  const row = document.querySelector('.g-row.is-spot'), box = row && row.getBoundingClientRect();
  return { git: !document.querySelector('#view-git').hidden, row: row ? row.dataset.cid === c.id : false, onScreen: !!box && box.top >= 0 && box.bottom <= innerHeight }; })`);
assert.deepEqual(spot, { git: true, row: true, onScreen: true });
const after = await ev(`(async () => { document.querySelector('.g-row[data-cid]:not(.is-spot)').click(); await new Promise(r => setTimeout(r, 500));
  const d = await fetch('/api/data').then(r => r.json()); return { spot: !!document.querySelector('.g-row.is-spot'), old: ${gitText}.includes('Kept the plan'), archived: Object.values(d.threads).filter(t => t.archived).length }; })()`);
assert.deepEqual(after, { spot: false, old: false, archived: 1 });
// The search box looks for each word apart: in any order, one in the record and one in its line's name; a word that is nowhere finds nothing.
const lit = q => ev(`(async () => { const b = document.querySelector('#q'); b.value = ${JSON.stringify(q)}; b.dispatchEvent(new Event('input')); await new Promise(r => setTimeout(r, 500));
  return [...document.querySelectorAll('.g-row[data-cid]:not(.is-dim)')].some(r => r.textContent.includes('Book the train')); })()`);
assert.deepEqual([await lit('train book'), await lit('train trip'), await lit('train zebra'), await lit('Book the train')], [true, true, false, true]);
await lit('');
// The server cannot read its data file (500): the page says why and keeps the lines it shows, not an empty canvas.
// A real change on the server makes the page fetch the data again; that fetch gets the 500.
const kept = await ev(`(async () => { const f = window.fetch, rows = () => [...document.querySelectorAll('.g-row[data-cid]')].filter(r => r.textContent.includes('Book the train')).length;
  const before = rows();
  window.fetch = (u, o) => (String(u).startsWith('/api/data') ? Promise.resolve(new Response(JSON.stringify({ error: 'data.json could not be read' }), { status: 500, headers: { 'content-type': 'application/json' } })) : f(u, o));
  await f('/api/docs/commits/cBrowser', { method: 'PUT', headers: { 'X-Trace-Canvas': '1' }, body: JSON.stringify({ thread: 'inbox', kind: 'idea', title: 'poke', ts: Date.now(), parents: [] }) });
  await new Promise(r => setTimeout(r, 1500)); window.fetch = f;
  return { before, after: rows(), toast: document.querySelector('#toast').textContent }; })()`);
assert.ok(kept.before > 0 && kept.after === kept.before, 'the lines shown stay ' + JSON.stringify(kept)); assert.match(kept.toast, /could not be read/);
console.log(JSON.stringify({ ok, bad, down, dl, live, peek }, null, 1));
await fetch('http://127.0.0.1:' + CDP + '/json/close/' + v.id);
console.log('PASSED'); process.exit(0);
