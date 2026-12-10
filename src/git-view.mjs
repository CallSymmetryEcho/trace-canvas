// What a commit on the canvas changed, read from git when the page asks. Nothing is stored: a
// record keeps its sha and repository, git keeps the rest. Read-only, no shell, capped output, and
// a plain reason instead of an error when the repository or the commit is not here any more.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMachine, q } from './agents.mjs';
import { ARGS, otherMachines } from './remote.mjs';
import { home as dataHome, readConfig } from './store.mjs';
import { findCopy } from './places.mjs';

const SHA = /^[0-9a-f]{7,40}$/;
const CAP = 200 * 1024; // one diff
const GENERATED = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|[^/]+\.lock|[^/]+\.min\.(js|css)|[^/]+\.map)$|(^|\/)(dist|build)\//;
// No colour, no external diff or textconv programs from the repository's config, paths as they are.
const PLAIN = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];
// A merge commit's change against its first parent (what a merged pull request brought in): git show's own combined diff is empty for a
// clean merge, so its files were listed with no diff. -m --first-parent works on old git too.
const SHOW = [...PLAIN, '-m', '--first-parent'];

// at: { repo } here, or { repo, machine } on another machine over ssh (the same git command, quoted for its shell).
function git(at, args, maxBuffer = 4 * CAP) {
  if (at.machine && !isMachine(at.machine)) return Promise.resolve(null); // as a git that failed
  const cmd = ['git', '-C', at.repo, '-c', 'core.quotepath=off', ...args];
  const [bin, argv, timeout] = at.machine ? ['ssh', [...ARGS, at.machine, cmd.map(q).join(' ')], 15000] : [cmd[0], cmd.slice(1), 5000];
  return new Promise(resolve => execFile(bin, argv, { timeout, maxBuffer, encoding: 'utf8' }, (e, out) => {
    if (!e) return resolve({ out });
    resolve(e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? { out, truncated: true } : null);
  }));
}

// Commits logged by the hooks carry gitCommit; tools/git_to_canvas.mjs-style records carry it in their id.
const shaOf = c => (c && (c.gitCommit || ((c.id || '').match(/^c-git-([0-9a-f]{7,40})$/) || [])[1])) || null;
const firstLine = s => String(s || '').split('\n')[0].trim();

// Where to look: the record's own repository, its session's folder, its line's folder, then every
// folder the canvas knows, which finds commits logged before records kept their repository, and every
// repository another record names: a commit made on another machine is found in this one's clone.
function candidates(d, c) {
  const s = (d.sessions || {})[c.session], th = d.threads[c.thread];
  const lines = Object.values(d.threads).map(t => firstLine(t.note)), sessions = Object.values(d.sessions || {}).map(x => x.cwd);
  const repos = Object.values(d.commits).map(x => x.repo);
  return [...new Set([c.repo, s && s.cwd, th && firstLine(th.note), ...lines, ...sessions, ...repos].filter(p => p && path.isAbsolute(p)))];
}

const found = new Map(); // sha → { repo, machine? }; ponytail: first-in-first-out at 200, enough for one person's canvas
const remember = (sha, at) => { found.set(sha, at); if (found.size > 200) found.delete(found.keys().next().value); return { sha, ...at }; };
async function locate(d, c) {
  const sha = shaOf(c);
  if (!sha || !SHA.test(sha)) return { missing: 'no-commit' };
  if (found.has(sha)) return { sha, ...found.get(sha) };
  const here = candidates(d, c).filter(p => fs.existsSync(p));
  for (let repo of here) {
    if (await git({ repo }, ['cat-file', '-e', `${sha}^{commit}`])) {
      const top = await git({ repo }, ['rev-parse', '--show-toplevel']);
      repo = (top && top.out.trim()) || repo; // a session's subfolder names its repository's root
      return remember(sha, { repo });
    }
  }
  // No clone here: read it on the machine it was made on, when that is allowed and it is one we know.
  const away = c.machine && c.repo && readConfig().awayGit && otherMachines(d).includes(c.machine) && { repo: c.repo, machine: c.machine };
  if (away && await git(away, ['cat-file', '-e', `${sha}^{commit}`])) return remember(sha, away);
  // Not here: say which computer it was made on, so the person knows where to look.
  const missing = !here.length || (c.repo && !fs.existsSync(c.repo)) ? 'no-repo' : 'no-commit';
  return { sha, missing, ...(missing === 'no-repo' && c.machine ? { machine: c.machine } : {}) };
}

// What a changed file is to a reader: source first, then tests, then docs; binary and generated files (lock files, builds) last.
const TEST = /(^|\/)(tests?|__tests__|spec|fixtures|e2e)\/|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/i;
const DOC = /\.(md|markdown|rst|txt|adoc)$|(^|\/)(docs?|site)\/|(^|\/)(LICENSE|CHANGELOG|README)[^/]*$/i;
export const roleOf = (file, binary) => (binary || GENERATED.test(file) ? 'gen' : TEST.test(file) ? 'test' : DOC.test(file) ? 'doc' : 'src');
const RANK = { src: 0, test: 1, doc: 2, gen: 3 };
// numstat lines → files, by role (roleOf), the biggest change first within each.
function filesOf(out) {
  return out.split('\n').filter(l => /^(\d+|-)\t(\d+|-)\t/.test(l)).map(l => {
    const [a, del, ...p] = l.split('\t'), file = p.join('\t'), binary = a === '-';
    return { path: file, add: binary ? 0 : Number(a), del: binary ? 0 : Number(del), binary, generated: GENERATED.test(file), role: roleOf(file, binary) };
  }).sort((x, y) => RANK[x.role] - RANK[y.role] || (y.add + y.del) - (x.add + x.del));
}

/**
 * One record's commit: its metadata and changed files. With `against` (another record), the files
 * that differ between the two commits, from the earlier to the later.
 */
export async function commitInfo(d, id, against = null) {
  const c = d.commits[id];
  if (!c) return { error: 'No such record' };
  const at = await locate(d, c);
  if (at.missing) return at;
  const meta = await git(at, ['show', '-s', '--format=%H%x1f%s%x1f%an%x1f%aI%x1f%B', at.sha]);
  if (!meta) return { sha: at.sha, missing: 'no-commit' };
  const [sha, subject, author, date, full = ''] = meta.out.trim().split('\x1f');
  // The whole message, without the trailers (Co-Authored-By: …) at its end: the page shows it above the files as the summary.
  const message = full.split('\n').filter(l => !/^[A-Za-z][A-Za-z-]+: \S/.test(l) || !/^(co-authored-by|signed-off-by|claude-session|reviewed-by):/i.test(l)).join('\n').trim().slice(0, 4000) || subject;
  const info = { id, repo: at.repo, ...(at.machine ? { machine: at.machine } : {}), sha, short: sha.slice(0, 7), subject, message, author, date };
  if (!against) {
    const ns = await git(at, ['show', ...SHOW, '--numstat', '--format=', sha]);
    return { ...info, files: ns ? filesOf(ns.out) : [] };
  }
  const o = d.commits[against], other = shaOf(o);
  if (!o || !other || !SHA.test(other) || !(await git(at, ['cat-file', '-e', `${other}^{commit}`]))) return { ...info, against: { id: against, missing: 'no-commit' }, files: [] };
  const [from, to] = o.ts < c.ts ? [other, sha] : [sha, other];
  const ns = await git(at, ['diff', ...PLAIN, '--numstat', from, to]);
  return { ...info, against: { id: against, sha: other, short: other.slice(0, 7) }, from, to, files: ns ? filesOf(ns.out) : [] };
}

// Where each hunk of a diff sits in the file as it is after the change: its language when the file holds several (a page: css inside
// <style>, js inside <script>), and the function, class, test, CSS rule or heading around its first changed line. Read from indentation:
// from that line upwards, each less-indented line is an enclosing block, and the first that names something is the scope.
// ponytail: no parser, so code that is not indented by nesting gets no scope (the page then shows git's own hunk text).
const JS_SCOPE = [
  [/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/, m => `function ${m[1]}`],
  [/^(?:export\s+)?(?:default\s+)?class\s+([\w$]+)/, m => `class ${m[1]}`],
  [/^(?:test|it|describe)\(\s*(['"`])(.+?)\1/, m => `test: ${m[2]}`],
  // A name given to a function, or to an object or list written over several lines; any other assignment is just a statement.
  [/^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:(?:async\s+)?function\b|(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>|[[{]\s*$)/, m => m[1]],
  [/^([\w$]+)\s*:\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/, m => m[1]],
  [/^(?:static\s+|async\s+|get\s+|set\s+)*([\w$]+)\s*\([^)]*\)\s*\{\s*$/, m => (/^(if|for|while|switch|catch|function|return|with)$/.test(m[1]) ? null : `${m[1]}()`)],
];
const SCOPES = {
  js: JS_SCOPE,
  css: [[/^([^{}/*][^{}]*?)\s*\{/, m => m[1]]],
  py: [[/^(?:async\s+)?def\s+(\w+)/, m => `def ${m[1]}`], [/^class\s+(\w+)/, m => `class ${m[1]}`]],
  json: [[/^"([^"]+)"\s*:\s*[{[]\s*$/, m => m[1]]],
  other: [[/^(?:pub(?:\([a-z]+\))?\s+)?(?:async\s+)?(?:fn|func)\s+(?:\([^)]*\)\s*)?(\w+)/, m => `func ${m[1]}`], [/^(?:[\w:<>,*&\s]+\s+)?(class|struct|interface|enum)\s+(\w+)/, m => `${m[1]} ${m[2]}`]],
};
const LANG = { js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'js', tsx: 'js', css: 'css', scss: 'css', less: 'css', py: 'py', json: 'json', md: 'md', markdown: 'md', html: 'html', htm: 'html' };
export function hunkPlaces(diff, text, file) {
  const lines = String(text).split('\n'), ext = LANG[(/\.([a-z0-9]+)$/i.exec(file) || [])[1]?.toLowerCase()] || 'other';
  let region = null;
  if (ext === 'html') {
    region = []; let cur = 'html';
    for (const l of lines) {
      region.push(cur);
      if (cur === 'html') cur = /<style\b[^>]*>(?!.*<\/style>)/i.test(l) ? 'css' : /<script\b[^>]*>(?!.*<\/script>)/i.test(l) ? 'js' : 'html';
      else if (/<\/(style|script)>/i.test(l)) cur = 'html';
    }
  }
  const indent = l => l.length - l.trimStart().length;
  const scopeAt = i => {
    const lang = region ? region[i] : ext;
    if (lang === 'md') { for (let j = i; j >= 0; j--) { const m = /^#{1,6}\s+(.+)/.exec(lines[j]); if (m) return m[1].trim(); } return null; }
    const pats = SCOPES[lang]; if (!pats) return null;
    let ind = lines[i] && lines[i].trim() ? indent(lines[i]) + 1 : Infinity; // + 1: the changed line itself may be the one that names the scope
    for (let j = i, n = 0; j >= 0 && n < 5000; j--, n++) {
      const l = lines[j];
      if (region && region[j] !== lang) break;
      if (!l || !l.trim() || indent(l) >= ind) continue;
      ind = indent(l);
      for (const [re, name] of pats) { const m = re.exec(l.trim()), s = m && name(m); if (s) return s.replace(/\s+/g, ' ').slice(0, 80); }
      if (!ind) break; // top level and unnamed: nothing encloses it
    }
    return null;
  };
  const out = []; let n = 0, open = false;
  for (const l of String(diff).split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { n = Number(h[1]); open = true; continue; }
    if (!open) { if (l[0] === ' ' || l[0] === '+') n++; continue; }
    if (l[0] === ' ') { n++; continue; }
    if (l[0] !== '+' && l[0] !== '-') continue;
    const i = Math.min(Math.max(n - 1, 0), lines.length - 1);
    out.push({ lang: region ? region[i] : '', scope: scopeAt(i) }); open = false;
    if (l[0] === '+') n++;
  }
  return out;
}

/** The diff of one file of a record's commit, or between two records' commits. */
export async function commitDiff(d, id, file, against = null) {
  const info = await commitInfo(d, id, against);
  if (info.missing || info.error || (info.against && info.against.missing)) return info;
  // Only a file git itself listed for this change, which also rules out paths like ../../x.
  if (!info.files.some(f => f.path === file)) return { error: 'That file is not part of this change' };
  const r = info.against
    ? await git(info, ['diff', ...PLAIN, info.from, info.to, '--', file], CAP)
    : await git(info, ['show', ...SHOW, '--format=', info.sha, '--', file], CAP);
  if (!r) return { error: 'git could not show this diff' };
  // The file as it is after the change, to place each hunk in it; a deleted or very large file has no places.
  const whole = await git(info, ['show', `${info.against ? info.to : info.sha}:${file}`], 12 * CAP);
  return { file, diff: r.out, truncated: !!r.truncated, hunks: whole && !whole.truncated ? hunkPlaces(r.out, whole.out, file) : [] };
}

/**
 * What a commit changes, for a person who will not read the code: two sentences for the whole commit and one per changed file on what
 * changed there and why, written by the person's own claude or codex (ask) from the commit message and the diffs. The page asks for it
 * once, on the computer itself, and the answer is kept on the record (server.mjs /api/git/explain), so opening the record costs nothing.
 */
export async function explainCommit(d, id, lang, ask) {
  const info = await commitInfo(d, id);
  if (info.error || info.missing) return { error: info.error || 'This commit is not on this computer' };
  const files = info.files.filter(f => f.role !== 'gen').slice(0, 30), parts = [];
  let room = 120000; // characters of diff in all; ponytail: a commit larger than this is explained from its first files and the message
  for (const f of files) {
    if (room <= 0) break;
    const r = await git(info, ['show', ...SHOW, '--format=', info.sha, '--', f.path], CAP);
    const text = ((r && r.out) || '').split('\n').map(l => (l.length > 400 ? l.slice(0, 400) + ' …' : l)).join('\n').slice(0, Math.min(12000, room));
    room -= text.length; parts.push(`### ${f.path} (+${f.add} -${f.del})\n${text}`);
  }
  const prompt = [
    'Below is one git commit: its message, then the diff of each changed file.',
    `For a person who will not read the code, write in ${lang === 'zh' ? 'Simplified Chinese (简体中文)' : 'English'}:`,
    '- "summary": at most two sentences on what this commit changes and why;',
    '- "files": for each file path below, one sentence on what changed in that file and why, in plain words, no code, at most 60 characters in Chinese or 30 words in English.',
    'Use only what the message and the diffs show. Where the reason is not shown, say what changed and leave the reason out.',
    'Answer with JSON only, no other text: {"summary": "…", "files": {"<path>": "…"}}',
    '', '## Message', info.message, '', '## Files', ...parts,
  ].join('\n');
  let j;
  try { j = JSON.parse(/\{[\s\S]*\}/.exec(await ask(prompt, { timeout: 240000 }))[0]); } catch (e) { return { error: e instanceof SyntaxError || e instanceof TypeError ? 'The answer could not be read' : e.message }; }
  const str = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const notes = { sha: info.sha, summary: str(j.summary, 400), files: Object.fromEntries(info.files.map(f => [f.path, str(j.files && j.files[f.path], 240)]).filter(x => x[1])) };
  return notes.summary || Object.keys(notes.files).length ? { notes } : { error: 'The answer could not be read' };
}

const home = p => p.replace(/^~(?=\/|$)/, os.homedir());
const links = (c, p) => (c.links || []).some(l => String(l).trim() === p);
const isFile = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };
// A file a record changed opens when it is a report or an image; code and data an agent touched are read only when linked.
const CHANGED = /\.(md|markdown|txt|png|jpe?g|gif|webp|svg|pdf)$/i;
const MACHINE = /^[A-Za-z0-9][\w.-]*$/; // an ssh alias, never an option
// The other machine a path this one does not have is likely on: one whose sessions run under the same home folder
// (/Users/ann is the Mac's), or for a ~ path the machine that last worked on the record's line. '' when none.
function elsewhere(d, c, p, me) {
  const ss = Object.values(d.sessions || {}).filter(x => x.machine && x.machine !== me).sort((a, b) => (b.last || 0) - (a.last || 0));
  const homeDir = (/^\/(?:Users|home)\/[^/]+/.exec(p) || [])[0];
  const s = homeDir ? ss.find(x => String(x.cwd || '').startsWith(homeDir)) : p.startsWith('~') ? ss.find(x => x.thread === c.thread) : null; // path-text: another machine's folder, which this one cannot resolve
  return s ? s.machine : '';
}
/**
 * Where a file a record names is. The page reads nothing else: a path some record links, or (with rec) one that
 * record lists among its changed files. A relative path is looked for from the session's folder upward (the hooks
 * note changed files from the repository's root). Returns { file } here; { file, from, at, away } for a copy pulled
 * from the machine that wrote the record; { error: 'away', away } when only that machine has it; or { error }.
 * away: { machine, there (the path on it, or null), cwd, p, copy (where the pulled copy is kept) }.
 */
function place(d, p, rec, env) {
  const c = rec ? d.commits[rec] : Object.values(d.commits || {}).find(x => links(x, p));
  if (!c || !(links(c, p) || (rec && CHANGED.test(p) && (c.files || []).includes(p)))) return { error: 'unlinked' };
  const s = (d.sessions || {})[c.session], cwd = (s && s.cwd) || '';
  const me = readConfig(env).machine;
  let machine = c.machine || (s && s.machine) || '', here = !machine || machine === me, abs = /^[/~]/.test(p);
  // A changed file is noted from the repository's root, which need not be the session's folder (a session started in
  // the home folder, working in a project under it): the record keeps that root.
  if (!abs && c.root) {
    const root = path.posix.resolve(home(c.root)), at = path.posix.resolve(root, p);
    if (at !== root && !at.startsWith(root.endsWith('/') ? root : root + '/')) return { error: 'unlinked' }; // a changed file is inside its repository: "../x" is not one
    p = at; abs = true;
  }
  if (abs) { if (isFile(home(p))) return { file: home(p) }; }
  else {
    if (here && path.isAbsolute(cwd)) for (let dir = cwd; ; dir = path.dirname(dir)) {
      if (isFile(path.join(dir, p))) return { file: path.join(dir, p) };
      if (dir === path.dirname(dir)) break;
    }
    // A record from before roots were kept: the full path its own text gives for that file.
    const full = (String(c.body || '').match(/(?:~|\/)[^\s`'"<>()，。；、：]*/g) || []).find(x => x.endsWith('/' + p));
    if (full) { p = full; abs = true; if (isFile(home(p))) return { file: home(p) }; }
  }
  // Not where the record says: where its project went, or a backup of it (src/places.mjs), on this machine.
  const full0 = abs ? p : path.isAbsolute(cwd) ? path.posix.join(cwd, p) : '', alt = full0 && findCopy(d, full0, machine || me, env);
  if (alt) return { file: alt.file, via: { role: alt.role, path: alt.path } };
  // Written here but not here: an agent on this machine can write a file on another one over ssh and link its path there.
  if (here && abs && me) { machine = elsewhere(d, c, p, me); here = !machine; }
  if (here || !MACHINE.test(machine) || !(abs || cwd)) return { error: 'missing' };
  const root = path.join(dataHome(env), 'files', machine), copy = path.join(root, (abs ? p : path.posix.join(cwd, p)).replace(/^~/, '_home'));
  if (!copy.startsWith(root + path.sep)) return { error: 'missing' };
  const away = { machine, p, cwd, abs, copy, root };
  return isFile(copy) ? { file: copy, from: machine, at: fs.statSync(copy).mtimeMs, away } : { error: 'away', machine, away };
}
// The images a report shows as ![alt](src), and where this computer keeps its copy of one from a report pulled from
// another machine: beside the report's copy for a relative src, under that machine's folder for a full path.
const MD_IMG = /!\[[^\]]*\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const srcOf = v => { try { return decodeURI(v); } catch { return v; } };
function imgCopy(a, src) {
  const f = /^[/~]/.test(src) ? path.join(a.root, src.replace(/^~/, '_home')) : path.resolve(path.dirname(a.copy), src);
  return f.startsWith(a.root + path.sep) ? f : '';
}
/** Pulls a file only another machine has (place() says which) over ssh, key login only, into this computer's copy. A report
 * brings the images it shows along (at most 20, each as it can be had), so it reads whole here. { ok } or { error }. */
export function pullFile(d, want, rec, env = process.env, run = execFile) {
  const p = String(want || '').trim(), at = place(d, p, rec, env), a = at.away, cap = 10 << 20;
  if (!a) return Promise.resolve(at.error ? { error: at.error } : { ok: true });
  if (!isMachine(a.machine)) return Promise.resolve({ error: 'pull', machine: String(a.machine).slice(0, 60) });
  const f = v => (v.startsWith('~/') ? `"$HOME"/${q(v.slice(2))}` : q(v));
  // $f: the report on that machine; a relative one is looked for from the session's folder upward, as here.
  // a.p: the path as place() made it (joined to the record's root, or the full one its text names), not the one asked for.
  const find = a.abs ? `f=${f(a.p)}; [ -f "$f" ] || exit 3; `
    : `d=${q(a.cwd)}; while :; do [ -f "$d"/${q(a.p)} ] && break; [ "$d" = / ] && exit 3; d=$(dirname "$d"); done; f="$d"/${q(a.p)}; `;
  const get = (sh, to) => new Promise(resolve => run('ssh', [...ARGS, a.machine, find + sh], { timeout: 30000, maxBuffer: cap + 2, encoding: 'buffer' }, (e, out) => {
    if (e) return resolve({ error: e.code === 3 ? 'gone' : 'pull', machine: a.machine });
    if (out.length > cap) return resolve({ error: 'bigImg' });
    // In a callback a throw is no rejection but the end of the process (the page server, on a copy path that is a file).
    try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, out); } catch { return resolve({ error: 'pull', machine: a.machine }); }
    resolve({ ok: true });
  }));
  return get(`exec head -c ${cap + 1} "$f"`, a.copy).then(async r => {
    if (!r.ok || !/\.(md|markdown)$/i.test(p)) return r;
    const srcs = [...new Set([...fs.readFileSync(a.copy, 'utf8').matchAll(MD_IMG)].map(m => srcOf(m[1])))].filter(v => IMG[((/\.(\w+)$/.exec(v) || [])[1] || '').toLowerCase()] && !/^[a-z][\w+.-]*:/i.test(v)).slice(0, 20);
    for (const src of srcs) {
      const to = imgCopy(a, src);
      if (to) await get(`g=${/^[/~]/.test(src) ? f(src) : `"$(dirname "$f")"/${q(src)}`}; [ -f "$g" ] && exec head -c ${cap + 1} "$g"; exit 3`, to);
    }
    return r;
  });
}
/** A local text file a record links (a report: .md, .markdown, .txt; or data and code a research card traces to: .csv, .tsv, .json,
 * .py, .r), or with rec a report that record changed, as text for the page, or an error code; ~ is the home folder.
 * from / at: it is this computer's copy of another machine's file, pulled then. */
export const TEXT_FILE = /\.(md|markdown|txt|csv|tsv|json|py|r)$/i;
export function readLinkedMd(d, want, rec, env = process.env) {
  const p = String(want || '').trim();
  if (!TEXT_FILE.test(p)) return { error: 'type' };
  const at = place(d, p, rec, env);
  if (at.error) return { error: at.error, ...(at.machine ? { machine: at.machine } : {}) };
  try {
    if (fs.statSync(at.file).size > 2 << 20) return { error: 'big' };
    return { text: fs.readFileSync(at.file, 'utf8'), ...(at.from ? { from: at.from, at: at.at } : {}), ...(at.via ? { via: at.via, file: at.file } : {}) };
  } catch { return { error: 'missing' }; }
}

const IMG = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf' }; // a PDF goes the images' way: handed over as it is, for the browser's own viewer
/** An image for the reader: one a record links, or (with from) one a linked .md report shows as ![alt](src), a relative src
 * taken from the report's folder. Nothing else is read; 10 MB at most. Returns { type, data } or { error }. */
export function readLinkedImage(d, want, from, rec, env = process.env) {
  const p = String(want || '').trim(), type = IMG[((/\.(\w+)$/.exec(p) || [])[1] || '').toLowerCase()];
  if (!type) return { error: 'type' };
  let file, more = {};
  if (from) {
    const md = readLinkedMd(d, from, rec, env);
    if (md.error) return md;
    if (![...md.text.matchAll(MD_IMG)].some(m => m[1] === p)) return { error: 'unlinked' };
    // Beside the report where it really is (a relative report is found from the session's folder); for a report pulled
    // from another machine, this computer's copy of the image, pulled with it.
    const at = place(d, String(from).trim(), rec, env), src = srcOf(p);
    file = at.from ? imgCopy(at.away, src) : /^[/~]/.test(src) ? home(src) : path.resolve(path.dirname(at.file), src);
    if (at.from) more = { from: at.from, at: at.at };
  } else {
    const at = place(d, p, rec, env);
    if (at.error) return { error: at.error, ...(at.machine ? { machine: at.machine } : {}) };
    file = at.file; if (at.from) more = { from: at.from, at: at.at };
  }
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { error: 'missing' };
    if (st.size > 10 << 20) return { error: 'bigImg' };
    return { type, data: fs.readFileSync(file), ...more };
  } catch { return { error: 'missing' }; }
}
