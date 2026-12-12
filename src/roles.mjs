// Roles: several agents on one line, each with a name, what it does, and a mark (a shape and a colour) the views draw it by.
// A role lives on its session (d.sessions[id].role = { name, does, mark: "shape/colour" }); a to-do for a role carries
// its name (c.role). A session with no role is the line's main agent (主力), drawn as today: a dot in the line's colour.
export const SHAPES = ['square', 'triangle', 'diamond', 'hexagon', 'star'];
export const COLORS = ['blue', 'purple', 'pink', 'teal', 'brown', 'slate']; // no green, orange or grey: those are the states
// Every pair once, and any 5 in a row differ in shape and colour (5 and 6 share no factor).
export const MARKS = Array.from({ length: SHAPES.length * COLORS.length }, (_, i) => `${SHAPES[i % SHAPES.length]}/${COLORS[i % COLORS.length]}`);
export const isMark = m => MARKS.includes(m);
export const MAIN = /^(主力|main)$/i;

const clean = (s, n) => [...String(s || '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/"/g, '”').trim()].slice(0, n).join('').trim();
/** "网页：写产品网页" → { name: '网页', does: '写产品网页' }; null when there is no name. */
export function parseRole(text) {
  const t = String(text || ''), i = t.search(/[：:]/);
  const name = clean(i < 0 ? t : t.slice(0, i), 24), does = i < 0 ? '' : clean(t.slice(i + 1), 160);
  return name ? { name, does } : null;
}
export const roleText = r => (r ? (r.does ? `${r.name}：${r.does}` : r.name) : '');
export const isMain = r => !r || MAIN.test(r.name);

// A line with its parent lines and every fork under them: one family, whose marks never clash.
function family(d, tid) {
  const up = t => (t && (t.parent || t.forkOf) && d.threads[t.parent || t.forkOf]) || null;
  let root = d.threads[tid];
  for (let n = 0; root && up(root) && n < 50; n++) root = up(root);
  const ids = new Set(root ? [root.id] : [tid]);
  for (let grew = true; grew;) { grew = false; for (const t of Object.values(d.threads)) if (!ids.has(t.id) && ids.has(t.parent || t.forkOf)) { ids.add(t.id); grew = true; } }
  return ids;
}
/** The mark a role takes on a line: the one it has elsewhere when free here; else the first whose shape and colour are
 * both unused in the line's family; else the first pair unused; else they repeat. A session of the same role does not
 * count as taking it (the role resumed in a new session keeps its mark). */
// The marks other roles hold in the line's family (another session of the same role does not count).
const others = (d, sid) => Object.entries(d.sessions || {}).filter(([id, s]) => id !== sid && s.role && s.role.mark);
const usedIn = (d, tid, name, sid) => { const fam = family(d, tid); return others(d, sid).filter(([, s]) => fam.has(s.thread) && s.role.name !== name).map(([, s]) => s.role.mark); };
export function pickMark(d, tid, name, sid = '') {
  const all = others(d, sid), used = usedIn(d, tid, name, sid);
  const same = all.find(([, s]) => s.role.name === name && isMark(s.role.mark) && !used.includes(s.role.mark));
  if (same) return same[1].role.mark;
  const part = (m, k) => m.split('/')[k], free = m => !used.includes(m), apart = m => !used.some(u => part(u, 0) === part(m, 0) || part(u, 1) === part(m, 1));
  // First a mark no other role holds anywhere: a role drawn beside other lines' roles (the live rows, a coordinator's
  // records on the lines it dispatches to) is not mistaken for one of them.
  const anywhere = new Set(all.filter(([, s]) => s.role.name !== name).map(([, s]) => s.role.mark));
  return MARKS.find(m => !anywhere.has(m) && apart(m)) || MARKS.find(m => free(m) && apart(m)) || MARKS.find(free) || MARKS[used.length % MARKS.length];
}
/** Gives a session a role (text "name：what it does"; empty takes it off), inside mutate(). mark: one of MARKS, else the
 * one it had (same name), else picked. Returns the role, or null. */
export function setRole(d, sid, text, { mark = '', thread = '' } = {}) {
  d.sessions ||= {};
  const s = d.sessions[sid] || (d.sessions[sid] = { id: sid, ...(thread ? { thread } : {}) });
  const r = parseRole(text);
  if (!r) { delete s.role; return null; }
  if (MAIN.test(r.name)) return (s.role = r);
  // Its mark stays while no other role in the line's family holds it (moved to another line, it may clash there).
  const tid = s.thread || thread, keep = s.role && s.role.name === r.name && isMark(s.role.mark) && !usedIn(d, tid, r.name, sid).includes(s.role.mark) ? s.role.mark : '';
  return (s.role = { ...r, mark: isMark(mark) ? mark : keep || pickMark(d, tid, r.name, sid) });
}
