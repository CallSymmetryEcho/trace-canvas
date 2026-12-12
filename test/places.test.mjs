// A project that moved or has a backup: its places are records on a line; a file opens from where the project is now,
// backup-fix lists what is missing and restores from a backup only after a yes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addCommit, createThread, mutate, readData } from '../src/store.mjs';
import { addPlace, checkFiles, placesOf, restoreFiles, unbackedProjects } from '../src/places.mjs';
import { readLinkedMd } from '../src/git-view.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'trace-canvas.mjs');
function sandbox() {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-places-')));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(top, 'tc'), TRACE_CANVAS_MACHINE: 'here' };
  const proj = path.join(top, 'proj'), nas = path.join(top, 'nas', 'proj'), bak = path.join(top, 'cloud', 'proj');
  for (const dir of [env.TRACE_CANVAS_HOME, path.join(proj, 'out'), path.join(nas, 'out'), path.join(bak, 'out')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(env.TRACE_CANVAS_HOME, 'config.json'), '{}');
  let tid, rec;
  mutate(d => {
    const t = createThread(d, { name: 'Paper' }); t.note = proj; tid = t.id;
    d.sessions.s1 = { id: 's1', thread: t.id, cwd: proj, machine: 'here' };
    rec = addCommit(d, { thread: t.id, kind: 'agent', title: 'Report written', links: [path.join(proj, 'out', 'report.md')], extra: { session: 's1', machine: 'here', files: ['out/fig.md'], root: proj } }).id;
  }, env);
  return { top, env, proj, nas, bak, tid, rec, cli: (...a) => execFileSync('node', [CLI, 'backup-fix', ...a], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
}

test('a project that moved: the place is a record on its line, its files open from the new folder, and nothing counts as missing', () => {
  const s = sandbox(), file = path.join(s.proj, 'out', 'report.md');
  fs.writeFileSync(path.join(s.nas, 'out', 'report.md'), '# At the NAS'); fs.writeFileSync(path.join(s.nas, 'out', 'fig.md'), '# Fig');
  fs.rmSync(s.proj, { recursive: true }); // the project is gone from where the records say
  assert.equal(readLinkedMd(readData(s.env), file, s.rec, s.env).error, 'missing');
  assert.equal(checkFiles(readData(s.env), null, s.env).missing, 2);

  const out = s.cli('Paper', '--moved', s.nas);
  const d = readData(s.env), pl = placesOf(d);
  assert.deepEqual(pl.map(p => [p.root, p.machine, p.role, p.path, p.on, p.thread]), [[s.proj, 'here', 'moved', s.nas, 'here', s.tid]]);
  assert.equal(d.commits[pl[0].rec].kind, 'decision');
  assert.equal(d.threads[s.tid].note, s.nas, 'the line keeps the new folder: new sessions start there');
  assert.match(out, /2 files? checked, 0 not on this machine/);
  const r = readLinkedMd(d, file, s.rec, s.env);
  assert.deepEqual([r.text, r.via], ['# At the NAS', { role: 'moved', path: s.nas }]);
  assert.equal(readLinkedMd(d, 'out/fig.md', s.rec, s.env).text, '# Fig', 'a changed file listed from the old root as well');
  // Another machine's places are not this one's: the same record there is still missing.
  assert.equal(readLinkedMd(d, file, s.rec, { ...s.env, TRACE_CANVAS_MACHINE: 'elsewhere' }).error !== undefined, true);
});

test('a lost file with a backup: listed, not restored without a yes, restored with one, never overwritten', () => {
  const s = sandbox(), file = path.join(s.proj, 'out', 'report.md'), kept = path.join(s.proj, 'out', 'fig.md');
  fs.writeFileSync(kept, '# Mine'); fs.writeFileSync(path.join(s.bak, 'out', 'report.md'), '# From the backup'); fs.writeFileSync(path.join(s.bak, 'out', 'fig.md'), '# Older');
  assert.deepEqual(unbackedProjects(readData(s.env), s.env).map(p => p.root), [s.proj]);
  s.cli('--project', s.proj, '--backup', s.bak);
  assert.deepEqual(unbackedProjects(readData(s.env), s.env), []);
  const listed = s.cli('Paper');
  assert.match(listed, /2 files? checked, 1 not on this machine/); assert.ok(listed.includes(path.join(s.bak, 'out', 'report.md')));
  // The reader opens the backup's copy meanwhile, and says where from.
  assert.equal(readLinkedMd(readData(s.env), file, s.rec, s.env).via.role, 'backup');
  // No terminal (an agent): it lists and stops.
  assert.match(s.cli('Paper', '--restore'), /Nothing was restored/); assert.equal(fs.existsSync(file), false);
  const done = s.cli('Paper', '--restore', '--yes');
  assert.match(done, /Restored 1/);
  assert.equal(fs.readFileSync(file, 'utf8'), '# From the backup'); assert.equal(fs.readFileSync(kept, 'utf8'), '# Mine', 'a file that is there is left alone');
  assert.ok(fs.existsSync(path.join(s.bak, 'out', 'report.md')), 'the backup keeps its copy');
  const d = readData(s.env);
  assert.ok(Object.values(d.commits).some(c => c.thread === s.tid && /Restored 1 file/.test(c.title) && c.links.includes(file)), 'the result is on the line');
  // restoreFiles itself never overwrites.
  fs.writeFileSync(file, '# Changed since');
  assert.deepEqual(restoreFiles([{ file, copy: { file: path.join(s.bak, 'out', 'report.md'), role: 'backup' } }]).skipped, [file]);
  assert.equal(fs.readFileSync(file, 'utf8'), '# Changed since');
});

test('a backup folder that is not there is not the same as a file that is lost', () => {
  const s = sandbox();
  fs.rmSync(path.join(s.proj, 'out', 'report.md'), { force: true });
  mutate(d => addPlace(d, { thread: s.tid, root: s.proj, machine: 'here', role: 'backup', dir: path.join(s.top, 'not-mounted'), on: 'here' }), s.env);
  const r = checkFiles(readData(s.env), [s.tid], s.env);
  assert.deepEqual([r.missing, r.items.every(i => i.copy === null)], [2, true]);
  assert.throws(() => addPlace({ commits: {}, threads: {} }, { root: 'relative', role: 'backup', dir: '/x' }), /full path/);
});

test('moved twice, a file opens from the second place; the moved place wins over a backup; the home folder is not a project', async () => {
  const { findCopy } = await import('../src/places.mjs');
  const s = sandbox(), file = path.join(s.proj, 'out', 'report.md'), disk2 = path.join(s.top, 'disk2', 'proj');
  fs.mkdirSync(path.join(disk2, 'out'), { recursive: true });
  fs.rmSync(s.proj, { recursive: true });
  mutate(d => addPlace(d, { thread: s.tid, root: s.proj, machine: 'here', role: 'backup', dir: s.bak, on: 'here' }), s.env);
  fs.writeFileSync(path.join(s.bak, 'out', 'report.md'), '# OLD backup');
  mutate(d => addPlace(d, { thread: s.tid, root: s.proj, machine: 'here', role: 'moved', dir: s.nas, on: 'here' }), s.env);
  fs.writeFileSync(path.join(s.nas, 'out', 'report.md'), '# At the NAS');
  assert.equal(findCopy(readData(s.env), file, 'here', s.env).role, 'moved'); // not the older backup noted first
  // then from the NAS to disk2, noted from where the line now keeps it (the NAS)
  fs.renameSync(path.join(s.nas, 'out', 'report.md'), path.join(disk2, 'out', 'report.md'));
  mutate(d => addPlace(d, { thread: s.tid, root: s.nas, machine: 'here', role: 'moved', dir: disk2, on: 'here' }), s.env);
  assert.equal(findCopy(readData(s.env), file, 'here', s.env).file, path.join(disk2, 'out', 'report.md'));
  assert.throws(() => mutate(d => addPlace(d, { thread: s.tid, root: os.homedir(), role: 'moved', dir: disk2 }), s.env), /not one project's folder/);
});

test('moves back and forth, noted twice each, stay a short list; moved back, a backup opens again', async () => {
  const { candidates, findCopy } = await import('../src/places.mjs');
  const s = sandbox(), file = path.join(s.proj, 'out', 'report.md');
  mutate(d => { for (let i = 0; i < 3; i++) for (const [root, dir] of [[s.proj, s.nas], [s.nas, s.proj]]) addPlace(d, { thread: s.tid, root, machine: 'here', role: 'moved', dir, on: 'here' }); }, s.env);
  assert.ok(candidates(readData(s.env), file, 'here', s.env).length <= 2);
  mutate(d => addPlace(d, { thread: s.tid, root: s.proj, machine: 'here', role: 'backup', dir: s.bak, on: 'here' }), s.env);
  fs.writeFileSync(path.join(s.bak, 'out', 'report.md'), '# backup');
  assert.equal(findCopy(readData(s.env), file, 'here', s.env).role, 'backup'); // the project is back at proj, its file gone
});

test('a backup on another machine (the NAS through bsuperstation): on record is enough; the CLI asks for --on, notes it on the files\' line, and agents read where the file is', async () => {
  const { top, env, proj, tid, rec, cli } = sandbox();
  // An inbox-free default: a line with no folder of its own whose records name the project's files.
  const stray = path.join(top, 'gone', 'notes.md'), gone = path.join(top, 'gone');
  let other;
  mutate(d => { other = createThread(d, { name: 'Notes' }).id; addCommit(d, { thread: other, kind: 'note', title: 'Notes kept', links: [stray, path.join(gone, 'b.md')], extra: { machine: 'here' } }); }, env);
  const before = cli('Paper');
  assert.match(before, /2 not on this machine\./);
  // A folder that is not here, without --on: refused, with the way to say it.
  assert.throws(() => cli('--backup', '/mnt/Projects/backup/proj', '--project', proj), /not on this machine.*--on/s);
  const out = cli('--backup', '/mnt/Projects/backup/proj', '--project', proj, '--on', 'bsuperstation');
  assert.match(out, /Noted on "Paper"/);
  assert.match(out, /4 not on this machine: 2 on record on another machine, 2 nowhere/);
  assert.match(out, /not here; backup on bsuperstation: \/mnt\/Projects\/backup\/proj\/out\/report\.md/);
  assert.doesNotMatch(out.split('/gone/')[0], /in no place on record/); // the project's own files; the other line's are not noted yet
  // No line keeps that folder: the line whose records name its files, not the inbox; --thread names one outright.
  assert.match(cli('--backup', '/mnt/Projects/gone', '--project', gone, '--on', 'bsuperstation'), /Noted on "Notes"/);
  assert.match(cli('--backup', '/mnt/Projects/gone2', '--project', gone, '--on', 'bsuperstation', '--thread', 'Paper'), /Noted on "Paper"/);
  assert.throws(() => cli('--backup', '/mnt/x', '--project', gone, '--on', 'bsuperstation', '--thread', 'Nope'), /No line named "Nope"/);
  // A file nobody noted stays "in no place on record", counted apart.
  mutate(d => addCommit(d, { thread: tid, kind: 'note', title: 'Lost', links: [path.join(top, 'elsewhere', 'lost.md')], extra: { machine: 'here' } }), env);
  assert.match(cli(), /1 nowhere/);
  // On bsuperstation itself the same place is its own folder: looked for there, not "on another machine".
  const r = checkFiles(readData(env), [tid], { ...env, TRACE_CANVAS_MACHINE: 'bsuperstation' });
  assert.equal(r.elsewhere, 0);
  // An agent reading the line sees where the linked file is.
  const { readThread } = await import('../src/ops.mjs');
  const w = readThread(readData(env), tid, { ids: [rec] }, env).records[0].where;
  assert.deepEqual(w, [{ link: path.join(proj, 'out', 'report.md'), backup: '/mnt/Projects/backup/proj/out/report.md', on: 'bsuperstation' }]);
  // The places themselves are said with their machine.
  assert.ok(placesOf(readData(env)).every(p => p.on === 'bsuperstation'));
});
