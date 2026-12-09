// Browser regression (npm run test:browser): typing into a record on the page while an agent changes another of its
// fields (marks the to-do done) keeps both: the page's save, sent after the typing stops, does not bring back the old
// value of a field the person did not touch.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
const data = () => fetch(new URL('/api/data', url)).then(r => r.json());
const task = (await data()).commits.find(c => c.title === 'Write the summary');
// Open the to-do as a person does: a press and release on its row in the line's card.
const at = await ev(`(() => { const r = document.querySelector('li[data-cid="${task.id}"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
for (const type of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
await wait(800);
await ev(`(document.querySelector('[data-act="rec-edit"]') || { click() {} }).click()`); await wait(500);
assert.ok(await ev(`(() => { const b = document.querySelector('#d-body'); if (b) b.focus(); return !!b; })()`), 'the body field is open');
// Typing: a key every 250 ms for 4 s, so the page's save (700 ms after the last key) is pending all along.
for (let i = 1; i <= 16; i++) {
  await call('Input.insertText', { text: 'x' });
  if (i === 6) assert.equal(spawnSync(process.execPath, ['bin/trace-canvas.mjs', 'done', task.id], { encoding: 'utf8' }).status, 0, 'the agent marks it done');
  await wait(250);
}
await wait(2500);
const after = (await data()).commits.find(c => c.id === task.id);
assert.equal(after.body, 'x'.repeat(16), 'what was typed is saved');
assert.equal(after.done, true, 'the agent\'s done is not undone by the page');
await fetch('http://127.0.0.1:' + CDP + '/json/close/' + v.id);
console.log('PASSED'); process.exit(0);
