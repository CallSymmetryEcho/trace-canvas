// Browser regression (npm run test:browser): on a phone, More → "Full screen: branches only" shows only the branch
// graph (no header, capture box, panel or zoom), keeps updating as records come, and ends by its button or by going back.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
const [url, repo = process.cwd()] = process.argv.slice(2), CDP = process.env.CDP_PORT || 9333, shots = process.env.SHOTS || '';
const v = await (await fetch('http://127.0.0.1:' + CDP + '/json/new?about:blank', { method: 'PUT' })).json();
const ws = new WebSocket(v.webSocketDebuggerUrl); let id = 0; const pend = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => ws.onopen = r);
const call = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async x => (await call('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true })).result.result?.value;
const wait = ms => new Promise(r => setTimeout(r, ms));
const shot = async name => { if (!shots) return; const r = await call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(`${shots}/${name}.png`, Buffer.from(r.result.data, 'base64')); };
await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await call('Page.enable'); await call('Page.navigate', { url }); await wait(3000);
const shown = sel => `(el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')(document.querySelector('${sel}'))`;
const state = `({ on: document.body.classList.contains('branch-screen'), header: ${shown('header.top')}, capture: ${shown('#capture')}, zoom: ${shown('#g-zoom')}, exit: ${shown('#bs-exit')}, git: ${shown('#git-body')},
  rows: [...document.querySelectorAll('#git-body .g-row .g-title')].map(x => x.textContent.trim()), top: Math.round(document.querySelector('#view-git').getBoundingClientRect().top) })`;
await shot('1-phone-before');
await ev(`document.querySelector('#more-btn').click()`); await wait(300);
await shot('2-more-menu');
await ev(`document.querySelector('[data-menu="branch-screen"]').click()`); await wait(800);
let s = await ev(state); console.log('on', JSON.stringify(s));
assert.deepEqual([s.on, s.header, s.capture, s.zoom, s.exit, s.git], [true, false, false, false, true, true], 'only the graph and the exit button show');
assert.equal(s.top, 0, 'the graph fills the screen from the top');
assert.ok(s.rows.some(r => r.includes('Blind review')), 'the branch graph is drawn');
await shot('3-branches-only');
// A record from outside (an agent) shows without touching the phone.
execFileSync('node', [repo + '/bin/trace-canvas.mjs', 'log', 'Round 2 done', '--thread', 'Review', '--kind', 'agent'], { stdio: 'ignore' });
await wait(3000);
s = await ev(state); console.log('updated', JSON.stringify(s.rows));
assert.ok(s.rows.some(r => r.includes('Round 2 done')) && s.on, 'it updates by itself and stays full screen');
await shot('4-updated');
// A tap on the graph opens nothing.
await ev(`(document.querySelector('#git-body .g-row') || document.body).click()`); await wait(400);
assert.equal(await ev(`document.querySelector('#detail').hidden || !${shown('#detail')}`), true, 'no panel');
// Out by its button…
await ev(`document.querySelector('#bs-exit').click()`); await wait(800);
s = await ev(state); assert.deepEqual([s.on, s.header, s.exit], [false, true, false], 'back to the page');
// …or by going back (the phone's back gesture).
await ev(`document.querySelector('#more-btn').click()`); await wait(200);
await ev(`document.querySelector('[data-menu="branch-screen"]').click()`); await wait(600);
assert.equal((await ev(state)).on, true);
await ev(`history.back()`); await wait(800);
s = await ev(state); assert.deepEqual([s.on, s.header], [false, true], 'back gesture ends it');
await fetch('http://127.0.0.1:' + CDP + '/json/close/' + v.id);
console.log('PASSED'); process.exit(0);
