// Browser regression (npm run test:browser): a line several agents work on opens into one strand per agent (by role,
// else session) from its panel, and folds back. The person's and the coordinator's records stay on the trunk. Folded,
// the graph is as before (SHOTS: screenshots to compare with an older build).
import assert from 'node:assert/strict';
import fs from 'node:fs';
const [url] = process.argv.slice(2), CDP = process.env.CDP_PORT || 9333, shots = process.env.SHOTS || '';
const v = await (await fetch('http://127.0.0.1:' + CDP + '/json/new?about:blank', { method: 'PUT' })).json();
const ws = new WebSocket(v.webSocketDebuggerUrl); let id = 0; const pend = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => ws.onopen = r);
const call = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async x => (await call('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true })).result.result?.value;
const wait = ms => new Promise(r => setTimeout(r, ms));
const shot = async name => { if (!shots) return; const r = await call('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 390, height: 844, scale: 1 } }); fs.writeFileSync(`${shots}/${name}.png`, Buffer.from(r.result.data, 'base64')); };
await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await call('Page.enable'); await call('Page.navigate', { url: url + '#git' }); await wait(3000);
await ev(`document.querySelector('#tab-git').click()`); await wait(800);
// x of each record's station, by title: the column it is drawn in.
const cols = `Object.fromEntries([...document.querySelectorAll('#git-body .g-row')].map(r => [r.querySelector('.g-title')?.textContent.trim(), (document.querySelector('#git-body svg [data-cid="' + r.dataset.cid + '"]') || { getBBox: () => ({ x: -1, width: 0 }) }).getBBox()]).filter(([t]) => t).map(([t, b]) => [t, Math.round(b.x + b.width / 2)]))`;
const folded = await ev(cols);
assert.equal(await ev(`document.querySelectorAll('#g-zoom button[aria-pressed="true"]').length`), 1, 'the zoom level is picked (the page state was whole)');
assert.equal(new Set(Object.entries(folded).filter(([t]) => !t.startsWith('Desk')).map(([, x]) => x)).size, 1, 'folded: one line');
await shot('1-folded');
if (await ev(`!!window.__noStrands`) || !(await ev(`typeof document !== 'undefined'`))) process.exit(0);
// The line's panel offers it (an older build has no such button: the folded shot is all it gives).
await ev(`[...document.querySelectorAll('#git-legend .lane-chip')].find(b => b.textContent.startsWith('Audit')).click()`); await wait(800);
const has = await ev(`!!document.querySelector('[data-act="strands"]')`);
if (!has && process.env.FOLDED_ONLY) { console.log('PASSED (folded only)'); process.exit(0); }
assert.ok(has, 'the panel offers one strand per agent');
await shot('2-panel');
await ev(`document.querySelector('[data-act="strands"]').click()`); await wait(800);
await ev(`document.querySelector('[data-act="close"]') && document.querySelector('[data-act="close"]').click()`); await wait(600);
const open = await ev(cols); console.log('strands', JSON.stringify(open));
const x = t => open[t];
assert.equal(x('Draft 1'), x('Draft 2'), 'the writer\'s records share a strand');
assert.equal(x('Write the report'), x('Draft 1'), 'a to-do for a role is on its strand');
assert.equal(x('Review of draft 1'), x('Review of draft 2'), 'the reviewer\'s too');
assert.notEqual(x('Draft 1'), x('Review of draft 1'), 'each role its own strand');
assert.equal(x('Plan the audit'), x('Merge the numbers'), 'the main agent\'s session is a strand');
assert.equal(x('Bin: audit the year'), x('Coordinator: carry on'), 'the person and the coordinator stay on the trunk');
assert.equal(new Set([x('Bin: audit the year'), x('Plan the audit'), x('Draft 1'), x('Review of draft 1')]).size, 4, 'trunk + 3 strands');
assert.ok(await ev(`!!document.querySelector('[data-strands-fold]')`), 'a chip folds it back');
await shot('3-strands');
await ev(`document.querySelector('[data-strands-fold]').click()`); await wait(800);
assert.deepEqual(await ev(cols), folded, 'folded back: as it was');
await shot('4-folded-again');
await fetch('http://127.0.0.1:' + CDP + '/json/close/' + v.id);
console.log('PASSED'); process.exit(0);
