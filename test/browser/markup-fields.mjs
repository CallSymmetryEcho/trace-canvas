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
assert.equal(await ev(`JSON.stringify(window.__xss || null)`), 'null', 'no markup from the data ran');
assert.equal(await ev(`[...document.querySelectorAll('a[href]')].filter(a => /^javascript:/i.test(a.getAttribute('href'))).length`), 0, 'no javascript: link');
await fetch('http://127.0.0.1:' + CDP + '/json/close/' + v.id);
console.log('PASSED'); process.exit(0);
