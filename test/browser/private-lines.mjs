// Browser regression (npm run test:browser): a private line carries a lock before its name, the page shows its records
// in full, a to-do given to the local model has the private box (not on a private line, where every run is private),
// and the line's panel opens the line again. SHOT_DIR: screenshots go there (desktop and phone widths).
import fs from 'node:fs';
const [url] = process.argv.slice(2), CDP = process.env.CDP_PORT || 9333, SHOTS = process.env.SHOT_DIR || '';
const v = await (await fetch('http://127.0.0.1:' + CDP + '/json/new?about:blank', { method: 'PUT' })).json();
const ws = new WebSocket(v.webSocketDebuggerUrl); let id = 0; const pend = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => ws.onopen = r);
const call = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async x => (await call('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true })).result.result?.value;
const wait = ms => new Promise(r => setTimeout(r, ms));
const shot = async name => { if (SHOTS) fs.writeFileSync(`${SHOTS}/${name}.png`, Buffer.from((await call('Page.captureScreenshot', { format: 'png' })).result.data, 'base64')); };
const data = async () => (await fetch(url + 'api/data')).json();
const size = (width, height, mobile) => call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
await size(1280, 800, false);
await call('Page.enable'); await call('Page.navigate', { url: url + '?lang=en' }); await wait(3000);
const d0 = await data(), arr = x => (Array.isArray(x) ? x : Object.values(x));
const priv = arr(d0.threads).find(t => t.name === 'Project data'), todo = arr(d0.commits).find(c => c.title === 'Tidy the figure folder');
const out = {};
out.cardLock = await ev(`[...document.querySelectorAll('.lk')].length > 0`);
out.cardText = await ev(`document.body.innerText.includes('Result: mean speed 70.26')`) || 'not on the canvas view';
await shot('private-canvas-desktop');
await ev(`document.querySelector('#goals-btn').click()`); await wait(700);
out.goalsLock = await ev(`[...document.querySelectorAll('#sheet-body .gl-head')].some(h => h.textContent.includes('Project data') && h.querySelector('.lk'))`);
out.goalsText = await ev(`document.querySelector('#sheet-body').innerText.includes('Analyse the rotation data')`);
out.localOption = await ev(`[...document.querySelectorAll('#sheet-body select[data-who] option')].some(o => o.value === 'local' && o.textContent === 'Local model')`);
out.boxes = await ev(`[...document.querySelectorAll('#sheet-body input[data-priv]')].map(b => b.dataset.priv).join()`);
await shot('private-goals-desktop');
await ev(`document.querySelector('#sheet-body input[data-priv]').click()`); await wait(900);
out.todoPrivate = arr((await data()).commits).find(c => c.id === todo.id).private;
await size(390, 844, true); await wait(500);
// A phone's Goals rows have no hand-over controls (as before), so no box there; the lock is there.
out.phoneLock = await ev(`(() => { const k = document.querySelector('#sheet-body .lk'); if (!k) return false; const r = k.getBoundingClientRect(); return r.width > 0 && r.right <= innerWidth; })()`);
await shot('private-goals-phone');
await size(1280, 800, false);
await ev(`[...document.querySelectorAll('#sheet-body .gl-head')].find(h => h.textContent.includes('Project data')).querySelector('button.linkish, [data-act="goto-thread"], a').click()`); await wait(800);
out.switchLabel = await ev(`(document.querySelector('[data-act="t-private"]') || {}).textContent || 'no switch'`);
await shot('private-line-panel-desktop');
await ev(`document.querySelector('[data-act="t-private"]').click()`); await wait(900);
out.opened = !arr((await data()).threads).find(t => t.id === priv.id).private;
out.switchAfter = await ev(`(document.querySelector('[data-act="t-private"]') || {}).textContent || 'no switch'`);
console.log(JSON.stringify(out, null, 1));
const ok = out.cardLock && out.goalsLock && out.goalsText && out.localOption && out.boxes === todo.id && out.todoPrivate === true && out.phoneLock === true && /Private/.test(out.switchLabel) && out.opened && /Make private/.test(out.switchAfter);
console.log(ok ? 'PASS' : 'FAIL');
await fetch('http://127.0.0.1:' + CDP + '/json/close/' + v.id); process.exit(ok ? 0 : 1);
