// The chronological strand overview opens from the line panel and folds back to the original graph.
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
// Sample what could be painted, rather than checking that an animation object exists.
const toggleFrames = selector => ev(`new Promise(resolve => {
  const pane = document.querySelector('.git-pane'), positions = new Set(), start = performance.now();
  const button = document.querySelector(${JSON.stringify(selector)});
  button.focus();
  button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  button.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  button.click();
  function frame(now) {
    const track = document.querySelector('.strand-track:nth-child(3)');
    if (track) positions.add(Math.round(track.getBoundingClientRect().top * 10));
    if (now - start < 650) requestAnimationFrame(frame);
    else resolve({ positions: positions.size, retained: pane === document.querySelector('.git-pane') });
  }
  requestAnimationFrame(frame);
})`);
const opened = await toggleFrames('[data-act="strands"]');
assert.ok(opened.positions >= 3 && opened.retained, 'several visible opening frames while the existing graph stays mounted');
await wait(800);
await ev(`document.querySelector('[data-act="close"]') && document.querySelector('[data-act="close"]').click()`); await wait(600);
const tracks = await ev(`[...document.querySelectorAll('.strand-track')].map(g => [...g.querySelectorAll('[data-cid] title')].map(n => n.textContent.split(' · ').at(-1)))`);
assert.deepEqual(tracks, [
  ['Bin: audit the year', 'Coordinator: carry on'],
  ['Plan the audit', 'Merge the numbers'],
  ['Write the report', 'Draft 1', 'Draft 2'],
  ['Review of draft 1', 'Review of draft 2'],
], 'trunk, explicit lead, then supporting roles, each ordered by time');
assert.deepEqual(await ev(cols), folded, 'the vertical list stays in chronological order and keeps its columns');
assert.match(await ev(`document.querySelector('.strand-label:nth-child(2)').textContent.trim()`), /^(主力|main agent)$/);
assert.equal(await ev(`document.querySelectorAll('.strand-owner').length`), 9, 'rows on this line identify their role');
assert.equal(await ev(`document.documentElement.scrollWidth <= innerWidth`), true, 'fits phone width');
await shot('3-strands');
const close = `document.querySelector('[data-strands-fold]').click()`;
const open = `document.querySelector('[data-act="strands"]').click()`;
const panel = `[...document.querySelectorAll('#git-legend .lane-chip')].find(b => b.textContent.startsWith('Audit')).click()`;
const closed = await toggleFrames('[data-strands-fold]');
assert.ok(closed.positions >= 3 && closed.retained, 'several visible closing frames without rebuilding the graph');
assert.equal(await ev(`document.querySelectorAll('.strand-panel').length`), 0);
assert.deepEqual(await ev(cols), folded, 'folded back: as it was');
await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
await ev(panel); await wait(250); await ev(open); await wait(250);
assert.equal(await ev(`document.querySelector('.strand-panel').getAnimations({subtree:true}).length`), 0);
await ev(close); await wait(100);
assert.equal(await ev(`document.querySelectorAll('.strand-panel').length`), 0);
await shot('4-folded-again');
await ev(`[...document.querySelectorAll('#git-legend .lane-chip')].find(b => b.textContent.startsWith('Desk')).click()`);
await wait(200); await ev(open); await wait(250);
assert.ok((await ev(`document.querySelector('.strand-label:nth-child(2)').textContent`)).includes('Claude Code'), 'without a main role the session with more records leads');
assert.equal(await ev(`document.querySelectorAll('.strand-track').length`), 3, 'resumed unlabelled sessions share one track per agent kind');
assert.ok(await ev(`document.querySelectorAll('.strand-bead').length > 0`), 'dense records become beads');
await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await wait(300);
assert.ok(await ev(`document.querySelector('.strand-axis').clientWidth > 600 && document.documentElement.scrollWidth <= innerWidth`), 'the desktop chart uses the available width');
await ev(close);
for (const height of [844, 480]) {
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height, deviceScaleFactor: 1, mobile: true });
  await wait(250);
  if (height === 844) await ev(`document.querySelector('#hist-btn').click()`);
  await ev(`document.querySelector('#more-btn').click()`);
  assert.ok(await ev(`(() => {
    const m = document.querySelector('#menu'), b = m.getBoundingClientRect();
    return [.18,.5,.9].every(f => m.contains(document.elementFromPoint(b.x + b.width/2, b.top + Math.min(innerHeight - b.top - 2, b.height)*f)));
  })()`), 'More menu receives pointer events at height ' + height);
  await ev(`document.querySelector('#more-btn').click()`);
  if (height === 844) await ev(`document.querySelector('#hist-btn').click()`);
}
await fetch('http://127.0.0.1:' + CDP + '/json/close/' + v.id);
console.log('PASSED'); process.exit(0);
