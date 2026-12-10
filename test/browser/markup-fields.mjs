// Browser regression (npm run test:browser): markup in a line's colour or place, a record's kind or a research run's
// version or address (from another machine, an import or an agent) does not run in the page, on the canvas, the
// branches or the timeline.
import assert from 'node:assert/strict';
const [url] = process.argv.slice(2), CDP = process.env.CDP_PORT || 9333;
const v = await (await fetch('http://127.0.0.1:' + CDP + '/json/new?about:blank', { method: 'PUT' })).json();
const ws = new WebSocket(v.webSocketDebuggerUrl); let id = 0; const pend = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => ws.onopen = r);
const call = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async x => (await call('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true })).result.result?.value;
const wait = ms => new Promise(r => setTimeout(r, ms));
await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await call('Page.enable'); await call('Page.navigate', { url }); await wait(3000);
for (const tab of ['#tab-git', '#tab-timeline']) { await ev(`(document.querySelector('${tab}') || { click() {} }).click()`); await wait(800); }
await ev(`(() => { const r = [...document.querySelectorAll('[data-cid]')].find(e => /Research/.test(e.textContent)); r && r.dispatchEvent(new MouseEvent('click', { bubbles: true })); })()`);
await wait(800);
// The research record opened in the details (from the branches): its links and a hand-entered run's address are links only
// when they are web addresses.
const rid = await ev(`fetch('/api/data').then(r => r.json()).then(d => d.commits.find(c => c.title === 'Research').id)`);
await ev(`document.querySelector('#tab-git').click()`); await wait(800);
await ev(`document.querySelector('.g-row[data-cid="' + ${JSON.stringify(rid)} + '"]').dispatchEvent(new MouseEvent('click', { bubbles: true }))`); await wait(1000);
assert.ok(await ev(`!!document.querySelector('#detail a[href="https://example.invalid/ok"]')`), 'the details show the record\'s links');
assert.ok(await ev(`document.querySelector('#detail').innerHTML.includes('An older run')`), 'the details show the hand-entered run');
assert.equal(await ev(`[...document.querySelectorAll('a[href]')].filter(a => /^javascript:/i.test(a.getAttribute('href'))).length`), 0, 'no javascript: link in the details');
// The same pasted as a whole JSON document into the capture box (an import made on the page).
const bad = `x"><img src=x onerror="(window.__xss=window.__xss||[]).push('import')">`;
const pasted = JSON.stringify({ threads: [{ id: 'timp1', name: 'Pasted', color: bad, x: bad, y: 10 }, { id: 'timp2', name: 'Styled', color: 'red;background:url(//x.invalid/a)' }], commits: [{ id: 'cimp1', thread: 'timp1', title: 'p', kind: bad }] });
await ev(`(() => { document.querySelector('#cap-text').value = ${JSON.stringify(pasted)}; document.querySelector('#capture').requestSubmit(); })()`);
await wait(1500);
assert.equal(await ev(`fetch('/api/data').then(r => r.json()).then(d => (d.threads.find(t => t.id === 'timp1') || {}).color)`), '#5B6B7F', 'the pasted line was taken, with no markup in its colour');
assert.equal(await ev(`fetch('/api/data').then(r => r.json()).then(d => (d.threads.find(t => t.id === 'timp2') || {}).color)`), '#5B6B7F', 'no CSS declarations of its own in a colour');
assert.equal(await ev(`JSON.stringify(window.__xss || null)`), 'null', 'no markup from the data ran');
assert.equal(await ev(`document.querySelectorAll('[data-xss]').length`), 0, 'a quote in a name or title does not end its attribute');
assert.equal(await ev(`[...document.querySelectorAll('a[href]')].filter(a => /^javascript:/i.test(a.getAttribute('href'))).length`), 0, 'no javascript: link');
// An SVG a record links opens in the reader from a data: URL (no origin), never a blob: URL of the page's own.
const svg = await ev(`fetch('/api/data').then(r => r.json()).then(d => d.commits.flatMap(c => c.links || []).find(l => l.endsWith('.svg')))`);
await ev(`(() => { const b = document.createElement('button'); b.dataset.act = 'view-img'; b.dataset.path = ${JSON.stringify(svg)}; document.querySelector('#detail').append(b); b.click(); })()`);
await wait(1500);
assert.match(await ev(`(document.querySelector('#sheet-body img') || {}).src || ''`), /^data:image\/svg\+xml/, 'an SVG is shown from a data: URL');
await fetch('http://127.0.0.1:' + CDP + '/json/close/' + v.id);
console.log('PASSED'); process.exit(0);
