// Browser regression (npm run test:browser): in History, a line of an archived project (its name, or one of its key
// records) opens that project as it was, view only, with the line picked; it went to the workspace's canvas, where an
// archived line is not drawn, so nothing showed (12/11).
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
const state = `({ peek: document.body.classList.contains('hist-peek'), banner: (document.querySelector('#focus-banner .fb-name') || {}).textContent || '', git: document.querySelector('#tab-git').getAttribute('aria-selected'), rows: [...document.querySelectorAll('#git-body .g-row .g-title')].map(x => x.textContent.trim()), panel: (document.querySelector('#t-name') || {}).value || '' })`;
for (const pick of ['[data-hist-rec]', '[data-hist-line]']) {
  await ev(`document.querySelector('#history').hidden && document.querySelector('#hist-btn').click()`); await wait(800); // back from a project, History is open already
  await ev(`document.querySelector('#history ${pick}').click()`); await wait(1200);
  const s = await ev(state);
  console.log(pick, JSON.stringify(s));
  assert.equal(s.peek, true, `${pick}: the project opens as it was`);
  assert.equal(s.banner, 'Side projects');
  assert.equal(s.git, 'true', 'in the Branches view');
  assert.ok(s.rows.some(r => r.includes('Host it on the NAS')), 'its records show');
  assert.ok(!s.rows.some(r => r.includes('Still going')), 'the workspace\'s lines do not');
  await ev(`document.querySelector('#peek-back').click()`); await wait(800); // back to History
}
await fetch('http://127.0.0.1:' + CDP + '/json/close/' + v.id);
console.log('PASSED'); process.exit(0);
