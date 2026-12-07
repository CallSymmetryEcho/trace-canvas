// The Branches view's columns (gitLanes in app/index.html): a family sits together.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const page = fs.readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
const gitLanes = new Function(`${page.slice(page.indexOf('// <lanes>'), page.indexOf('// </lanes>'))}; return gitLanes;`)();

test('a fork sits within two columns of its parent, a group\'s lines follow each other, and no two lines share a column and a row', () => {
  // Made in this order, all running at once (rows 0-100), as on a busy canvas: other projects' lines between a trip's.
  const T = { a: ['Work'], trip: ['Trip'], b: ['Work'], c: [''], sd: ['Trip'], d: ['Work'], e: [''], book: ['Trip', 'sd'], eat: ['Trip', 'book'], fun: ['Trip', 'book'], gift: ['Trip', 'sd'], edit: ['Trip', 'trip'], old: ['Past'], next: ['Later'] };
  const ids = Object.keys(T), info = new Map(ids.map(id => [id, { lo: 0, hi: 100 }]));
  info.set('old', { lo: 200, hi: 300 }); info.set('next', { lo: 110, hi: 150 }); // ended before the others began: its column is used again
  const { lane, n } = gitLanes(ids, info, id => T[id][1] || null, id => T[id][0] || '\t' + id);
  for (const id of ids) if (T[id][1]) assert.ok(Math.abs(lane.get(id) - lane.get(T[id][1])) <= 2, `${id} is ${lane.get(id)}, its parent ${lane.get(T[id][1])}`);
  const trip = ids.filter(id => T[id][0] === 'Trip').map(id => lane.get(id)).sort((x, y) => x - y);
  assert.equal(trip[trip.length - 1] - trip[0], trip.length - 1, 'the trip\'s lines are side by side');
  assert.equal(n, ids.length - 2); assert.equal(new Set(ids.filter(id => info.get(id).lo === 0).map(id => lane.get(id))).size, ids.length - 2);
  // A loop (two lines each forked from the other) still gets columns.
  assert.equal(gitLanes(['x', 'y'], new Map([['x', { lo: 0, hi: 1 }], ['y', { lo: 0, hi: 1 }]]), id => (id === 'x' ? 'y' : 'x'), () => 'G').n, 2);
});
