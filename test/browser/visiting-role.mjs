// A role from another line, shown on this one, never takes the mark of a role of this line.
import assert from 'node:assert/strict';
const [url] = process.argv.slice(2), CDP = process.env.CDP_PORT || 9333;
const v = await (await fetch('http://127.0.0.1:' + CDP + '/json/new?about:blank', { method: 'PUT' })).json();
const ws = new WebSocket(v.webSocketDebuggerUrl); let id = 0; const pend = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => ws.onopen = r);
const call = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async x => (await call('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true })).result.result?.value;
const wait = ms => new Promise(r => setTimeout(r, ms));
await call('Page.enable'); await call('Page.navigate', { url: url + '#git' }); await wait(3000);
await ev(`document.querySelector('#tab-git').click()`); await wait(800);
const mark = title => ev(`(() => { const r = [...document.querySelectorAll('#git-body .g-row')].find(r => r.querySelector('.g-title')?.textContent.trim() === ${JSON.stringify(title)}); const ic = r && r.querySelector('.actor .role-ic'); return ic ? ic.innerHTML : null; })()`);
const [review, visit, home] = [await mark('Review here'), await mark('Visit here'), await mark('At home')];
assert.ok(review && visit && home, 'each row draws its role mark');
assert.equal(review, home, 'the seed has the clash: both roles took the first mark of their own line');
assert.notEqual(visit, review, 'on the visited line the visitor takes a free mark');
console.log('PASSED');
process.exit(0);
